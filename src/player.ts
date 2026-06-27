import { spawn, ChildProcess, execSync, execFileSync } from 'child_process';

// 注入合成用户输入事件。
// 关键认知:屏保的覆盖层由 loginwindow 绘制(window layer >= 2000),
// killall ScreenSaverEngine 只杀掉动画引擎,覆盖层仍留在屏幕上盖住视频。
// 必须注入"真实位移的鼠标移动 + 按键"才能让 loginwindow 撤掉覆盖层。
// 同时这也重置了系统 HID 空闲计时,阻止屏保再次启动。
// 参数 jiggleOnly=1 时只做鼠标位移(用于播放期间周期性防屏保,无需按键)。
const INJECT_PY = `
import Quartz, time, sys
jiggle_only = len(sys.argv) > 1 and sys.argv[1] == '1'
loc = Quartz.CGEventGetLocation(Quartz.CGEventCreate(None))
x, y = loc.x, loc.y
# 真实位移的鼠标移动(+8px 再回到原位)
for nx, ny in [(x + 8, y + 8), (x, y)]:
    Quartz.CGEventPost(Quartz.kCGHIDEventTap,
        Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (nx, ny), 0))
    time.sleep(0.05)
if not jiggle_only:
    # 按一下左 Shift(无副作用),强制驱散屏保覆盖层
    for down in (True, False):
        Quartz.CGEventPost(Quartz.kCGHIDEventTap,
            Quartz.CGEventCreateKeyboardEvent(None, 56, down))
        time.sleep(0.02)
`;

export class Player {
  private proc: ChildProcess | null = null;
  private antiIdle: NodeJS.Timeout | null = null;

  /** 注入合成输入。dismiss=true 时带按键(驱散屏保覆盖层);否则仅鼠标位移(防屏保) */
  private inject(dismiss: boolean) {
    try {
      execFileSync('python3', ['-c', INJECT_PY, dismiss ? '0' : '1'], { stdio: 'ignore' });
    } catch {}
  }

  /** 投屏请求到达时驱散屏保覆盖层、点亮显示器 */
  wake() {
    this.inject(true);
    console.log('[Player] wake: 已驱散屏保覆盖层并点亮显示器');
  }

  /** 播放期间每 60 秒重置空闲计时,防止屏保(默认300秒触发)盖在视频上 */
  private startAntiIdle() {
    this.stopAntiIdle();
    this.antiIdle = setInterval(() => this.inject(false), 60 * 1000);
  }

  private stopAntiIdle() {
    if (this.antiIdle) { clearInterval(this.antiIdle); this.antiIdle = null; }
  }

  play(uri: string) {
    this.wake();
    this.stop();
    const ffplay = this.findFFplay();
    if (ffplay) {
      console.log(`[Player] ffplay: ${uri}`);
      this.proc = spawn(ffplay, ['-autoexit', '-fs', '-window_title', 'Mirror', uri], {
        detached: false,
        stdio: 'ignore',
      });
      this.startAntiIdle();
      this.proc.on('exit', () => { this.proc = null; this.stopAntiIdle(); });
      // 把 ffplay 窗口置顶到最前面。窗口创建+屏保刚撤掉需要时间,多次重试
      this.bringToFront();
    } else {
      console.log(`[Player] open: ${uri}`);
      spawn('open', [uri]);
    }
  }

  /** 把 ffplay 全屏窗口拉到最前(多次重试,等窗口就绪) */
  private bringToFront() {
    const raise = () => {
      try {
        execSync(`osascript -e 'tell application "System Events" to set frontmost of (every process whose name is "ffplay") to true'`, { stdio: 'ignore' });
      } catch {}
    };
    for (const delay of [600, 1200, 2000, 3000]) setTimeout(raise, delay);
  }

  stop() {
    if (this.proc) {
      this.proc.kill('SIGTERM');
      this.proc = null;
    }
    this.stopAntiIdle();
  }

  pause() {
    // ffplay: toggle pause with 'p' key — no stdin control in detached mode
    console.log('[Player] Pause (press p in ffplay window)');
  }

  private findFFplay(): string | null {
    for (const p of ['/opt/homebrew/bin/ffplay', '/usr/local/bin/ffplay', 'ffplay']) {
      try {
        execSync(`command -v ${p}`, { stdio: 'pipe' });
        return p;
      } catch {}
    }
    return null;
  }
}
