import { spawn, execSync, ChildProcess } from 'child_process';

export class AirPlayManager {
  private proc: ChildProcess | null = null;

  isUxPlayAvailable(): boolean {
    try { execSync('which uxplay', { stdio: 'pipe' }); return true; } catch { return false; }
  }

  start(name = 'Mac Mirror') {
    if (!this.isUxPlayAvailable()) {
      console.log('[AirPlay] UxPlay 未安装，安装命令: brew install uxplay');
      console.log('[AirPlay] 或使用系统内置: 系统设置 > 通用 > AirPlay与接力');
      return;
    }
    console.log(`[AirPlay] 启动 UxPlay: "${name}"`);
    this.proc = spawn('uxplay', ['-n', name, '-p'], {
      stdio: 'inherit',
    });
    this.proc.on('exit', (code) => {
      console.log(`[AirPlay] UxPlay 退出 (${code})`);
      this.proc = null;
    });
  }

  stop() {
    if (this.proc) { this.proc.kill(); this.proc = null; }
  }
}
