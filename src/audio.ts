/**
 * 音频滤镜图拼装。
 *
 * 出片时音频不是"贴上去就行"：开头要淡入、结尾要淡出、BGM 要压住人声、
 * 各段响度要一致（平台会按 LUFS 归一，源片不归一的话同一条视频声音忽大忽小）。
 * 这些都只是 ffmpeg filtergraph，抽成纯函数便于单测，也便于两种编码路径共用：
 * 边采边编（stdin 管道）和两段式编码用的是同一套输入索引约定 ——
 * 视频恒为第 0 路，旁白第 1 路，BGM 第 2 路（没有旁白时 BGM 占第 1 路）。
 */

export interface AudioTrackMix {
  /** ffmpeg 输入索引（视频恒为 0） */
  index: number;
  /** 从片头第几秒开始播放 */
  atSec: number;
  /** 线性增益，默认 1 */
  volume?: number;
  /** 本轨淡入秒数，默认 0 */
  fadeInSec?: number;
  /** 本轨淡出秒数，默认 0 */
  fadeOutSec?: number;
}

export interface AudioMixOptions {
  /** 附加音轨，按绝对片内时间定位 */
  tracks?: AudioTrackMix[];
  /** 有旁白/人声音轨输入 */
  voice?: boolean;
  /** 有 BGM 输入（调用方负责 -stream_loop -1 铺满） */
  bgm?: boolean;
  /** 旁白输入索引，默认 1 */
  voiceIndex?: number;
  /** BGM 输入索引，默认：有旁白时为 2，否则 1 */
  bgmIndex?: number;
  /** 旁白线性增益，默认 1 */
  voiceVolume?: number;
  /** BGM 线性增益，默认 0.25（比人声低约 11 dB） */
  bgmVolume?: number;
  /** 片长（秒）。给了才能算淡出起点；不给就只做淡入 */
  durationSec?: number;
  /** 开场淡入秒数，默认 0.3；0 关闭 */
  fadeInSec?: number;
  /** 结尾淡出秒数，默认 0.5；0 关闭 */
  fadeOutSec?: number;
  /** 有旁白时用 sidechaincompress 压低 BGM，默认 true */
  duckBgm?: boolean;
  /** 响度归一化目标 LUFS，默认 -14；false 关闭 */
  loudnormLufs?: number | false;
}

export const AUDIO_DEFAULTS = {
  voiceVolume: 1,
  bgmVolume: 0.25,
  fadeInSec: 0.3,
  fadeOutSec: 0.5,
  loudnormLufs: -14,
} as const;

/** 输出标签，两条路径都按它 map */
export const AUDIO_OUT_LABEL = "aout";

const FMT = "aformat=sample_rates=48000:channel_layouts=stereo";

/** 定点到 3 位小数，避免 0.30000000000000004 这种噪声写进 filtergraph */
function num(n: number): string {
  return String(Math.round(n * 1000) / 1000);
}

/**
 * 生成 filter_complex 字符串；没有音频输入时返回 undefined。
 * 返回的图固定输出一个名为 `aout` 的标签。
 */
export function buildAudioGraph(opts: AudioMixOptions): string | undefined {
  const hasVoice = opts.voice === true;
  const hasBgm = opts.bgm === true;
  const hasTracks = (opts.tracks?.length ?? 0) > 0;
  if (!hasVoice && !hasBgm && !hasTracks) return undefined;

  const voiceIndex = opts.voiceIndex ?? 1;
  const bgmIndex = opts.bgmIndex ?? (hasVoice ? 2 : 1);
  const voiceVolume = opts.voiceVolume ?? AUDIO_DEFAULTS.voiceVolume;
  const bgmVolume = opts.bgmVolume ?? AUDIO_DEFAULTS.bgmVolume;

  const parts: string[] = [];
  let voiceLabel: string | undefined;
  let bgmLabel: string | undefined;

  if (hasVoice) {
    parts.push(`[${voiceIndex}:a]${FMT},volume=${num(voiceVolume)}[voice]`);
    voiceLabel = "voice";
  }
  if (hasBgm) {
    parts.push(`[${bgmIndex}:a]${FMT},volume=${num(bgmVolume)}[bgm]`);
    bgmLabel = "bgm";
  }

  const trackLabels: string[] = [];
  for (let i = 0; i < (opts.tracks?.length ?? 0); i += 1) {
    const track = opts.tracks?.[i];
    if (!track) continue;
    const atSec = Math.max(0, track.atSec);
    const volume = track.volume ?? 1;
    const label = `track${i}`;
    const ms = Math.round(atSec * 1000);
    let chain = `[${track.index}:a]${FMT},volume=${num(volume)},adelay=${ms}|${ms},asetpts=PTS-STARTPTS`;
    const fadeIn = Math.max(0, track.fadeInSec ?? 0);
    const fadeOut = Math.max(0, track.fadeOutSec ?? 0);
    if (fadeIn > 0) chain += `,afade=t=in:st=${num(atSec)}:d=${num(fadeIn)}`;
    if (fadeOut > 0 && opts.durationSec !== undefined) {
      const trackEnd = atSec + fadeOut;
      if (trackEnd <= opts.durationSec) {
        chain += `,afade=t=out:st=${num(Math.max(atSec, opts.durationSec - fadeOut))}:d=${num(fadeOut)}`;
      }
    }
    parts.push(`${chain}[${label}]`);
    trackLabels.push(label);
  }

  let mixLabel: string;
  if (voiceLabel && bgmLabel) {
    // ducking：人声自己 split 一份当 sidechain 键，人声一起 BGM 就被压下去。
    // 阈值取 0.02（约 -34 dBFS）：正常口播（-14 LUFS ≈ -18 dBFS RMS）远在阈值之上，
    // 而安静段落又会自动放开，不会一直压着。
    if (opts.duckBgm !== false) {
      parts.push(`[${voiceLabel}]asplit=2[voiceMix][voiceKey]`);
      parts.push(
        `[${bgmLabel}][voiceKey]sidechaincompress=` +
          "threshold=0.02:ratio=6:attack=20:release=250[bgmDucked]",
      );
      voiceLabel = "voiceMix";
      bgmLabel = "bgmDucked";
    }
    parts.push(`[${voiceLabel}][${bgmLabel}]amix=inputs=2:duration=first:normalize=0[mixed]`);
    mixLabel = "mixed";
  } else {
    mixLabel = voiceLabel ?? bgmLabel ?? "mixed";
  }

  if (trackLabels.length > 0) {
    const inputs: string[] = [];
    if (hasVoice || hasBgm) inputs.push(mixLabel);
    inputs.push(...trackLabels);
    if (inputs.length === 1) {
      mixLabel = inputs[0];
    } else {
      parts.push(
        inputs.map((label) => `[${label}]`).join("") +
          `amix=inputs=${inputs.length}:duration=longest:normalize=0[mixedTracks]`,
      );
      mixLabel = "mixedTracks";
    }
  }

  const tail: string[] = [];
  const fadeIn = opts.fadeInSec ?? AUDIO_DEFAULTS.fadeInSec;
  if (fadeIn > 0) tail.push(`afade=t=in:st=0:d=${num(fadeIn)}`);

  const fadeOut = opts.fadeOutSec ?? AUDIO_DEFAULTS.fadeOutSec;
  // 没有片长算不出淡出起点：宁可只淡入，也不要淡在片子中间
  if (fadeOut > 0 && opts.durationSec !== undefined && opts.durationSec > 0) {
    const dur = Math.min(fadeOut, opts.durationSec);
    const start = Math.max(0, opts.durationSec - dur);
    tail.push(`afade=t=out:st=${num(start)}:d=${num(dur)}`);
  }

  if ((opts.tracks?.length ?? 0) > 0 && opts.durationSec !== undefined && opts.durationSec > 0) {
    tail.push(
      `apad=whole_dur=${num(opts.durationSec)},atrim=duration=${num(opts.durationSec)}`,
    );
  }

  const lufs = opts.loudnormLufs ?? AUDIO_DEFAULTS.loudnormLufs;
  if (lufs !== false && lufs !== 0) {
    // loudnorm 内部升到 192k，后面必须补一次重采样，否则成的音轨采样率不对
    tail.push(`loudnorm=I=${num(lufs)}:TP=-1:LRA=11`, "aresample=48000");
  }

  parts.push(tail.length > 0 ? `[${mixLabel}]${tail.join(",")}[${AUDIO_OUT_LABEL}]` : `[${mixLabel}]anull[${AUDIO_OUT_LABEL}]`);
  return parts.join(";");
}
