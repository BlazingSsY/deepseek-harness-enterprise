JZ Harness @VERSION@ (@ARCH@) portable package

1. Extract this archive and keep all files inside the folder together.
2. Double-click "JZ Harness.desktop" to start. If the file manager asks
   whether to trust or run the launcher, choose to trust or run it.
3. After the first start by double-clicking "JZ Harness.desktop", the shortcut
   shows the 机载 icon and is automatically registered in the system
   application menu. You can then start JZ Harness from the application menu;
   if you move the portable folder, double-click "JZ Harness.desktop" in the
   new folder to update the menu entry automatically.
4. If startup fails, the reason is logged in
   ~/.local/state/jz-harness/last-run.log. If ~/.local/state is not writable,
   the log falls back to $TMPDIR/jz-harness-<uid>-last-run.log (or console
   output only).

便携版使用说明

1. 解压此压缩包，保持文件夹内的文件在一起。
2. 双击“JZ Harness.desktop”启动。若文件管理器询问是否信任或运行该启动器，请选择信任或运行。
3. 首次双击“JZ Harness.desktop”启动后，快捷方式将显示中航机载图标，并自动注册到系统开始菜单，后续可直接从开始菜单点击启动；若移动了便携文件夹，重新双击新目录内的“JZ Harness.desktop”即可自动更新开始菜单入口。
4. 若启动失败，可在 ~/.local/state/jz-harness/last-run.log 查看具体原因。若 ~/.local/state 不可写，日志会自动回退到临时目录 $TMPDIR/jz-harness-<uid>-last-run.log（或仅控制台输出）。
