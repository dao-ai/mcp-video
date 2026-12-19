import Counter from "./_components/counter";

export default function Home() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center bg-zinc-50 font-sans dark:bg-black">
      <main className="flex w-full max-w-3xl flex-1 flex-col gap-10 px-8 py-24 sm:px-16">
        <header className="flex flex-col gap-3">
          <p className="text-sm font-medium uppercase tracking-[0.2em] text-zinc-500">
            next-dev-loop 演练
          </p>
          <h1 className="text-3xl font-semibold leading-tight tracking-tight text-black dark:text-zinc-50">
            改代码 → 运行时验证
          </h1>
          <p className="max-w-xl text-lg leading-8 text-zinc-600 dark:text-zinc-400">
            这个页面本身是服务端组件，下面的计数卡片是客户端组件。数字能变化，说明状态、事件处理和重新渲染都真的在浏览器里跑通了。
          </p>
        </header>

        <Counter initial={0} step={1} />

        <p className="text-sm text-zinc-500">
          验证顺序：编译无错 → 服务端无运行时报错 → 浏览器里点得动 → React 层状态与渲染边界对得上。
        </p>
      </main>
    </div>
  );
}
