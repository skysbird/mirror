import { SSDPServer } from './dlna/ssdp';
import { DLNAServer } from './dlna/server';
import { Player } from './player';
import { AirPlayManager } from './airplay';
import { getOrCreateUUID, getLocalIP } from './utils';

const DLNA_PORT = 7777;

async function main() {
  const uuid = getOrCreateUUID();
  const ip = getLocalIP();

  console.log('');
  console.log('╔══════════════════════════════════════════╗');
  console.log('║           Mac Mirror 投屏接收端            ║');
  console.log('╚══════════════════════════════════════════╝');
  console.log(`本机 IP: ${ip}`);
  console.log('');

  // --- DLNA ---
  const player = new Player();
  const dlna = new DLNAServer(uuid, DLNA_PORT);
  const ssdp = new SSDPServer(uuid, DLNA_PORT);

  dlna.on('setUri', (uri: string) => {
    console.log(`[DLNA] 收到投屏地址: ${uri}`);
  });
  dlna.on('play', (uri: string) => {
    console.log(`[DLNA] 开始播放`);
    player.play(uri);
  });
  dlna.on('stop', () => {
    console.log('[DLNA] 停止');
    player.stop();
  });
  dlna.on('pause', () => {
    console.log('[DLNA] 暂停');
    player.pause();
  });
  dlna.on('volume', (level: number, mute: boolean) => {
    console.log(`[DLNA] 音量: ${level}${mute ? ' (静音)' : ''}`);
  });

  await dlna.start();
  ssdp.start();
  console.log(`[DLNA] 已启动，设备名 "Mac Mirror"`);
  console.log(`[DLNA] 安卓手机：打开视频 → 投射/投屏 → 选择 "Mac Mirror"`);
  console.log('');

  // --- AirPlay ---
  const airplay = new AirPlayManager();
  if (airplay.isUxPlayAvailable()) {
    airplay.start('Mac Mirror');
    console.log('[AirPlay] UxPlay 已启动 → iPhone 控制中心 → 屏幕镜像 → "Mac Mirror"');
  } else {
    // macOS 内置 AirPlay 接收器，通过 Bonjour 广播为机器名
    console.log('[AirPlay] 系统内置 AirPlay 已可用（设备名: skysbird的Mac mini）');
    console.log('[AirPlay] iPhone: 控制中心 → 屏幕镜像 → "skysbird的Mac mini"');
    console.log('[AirPlay] 若看不到: 系统设置 → 通用 → AirPlay与接力 → 开启');
  }
  console.log('');

  // --- Miracast ---
  console.log('[Miracast] macOS 不支持 Wi-Fi Direct，无法原生接收 Miracast');
  console.log('[Miracast] 安卓屏幕镜像替代方案: brew install scrcpy');
  console.log('[Miracast]   USB 连接后运行: scrcpy');
  console.log('[Miracast]   WiFi 连接后运行: scrcpy --tcpip=<手机IP>');
  console.log('');

  console.log('Ctrl+C 退出');
  console.log('');

  process.on('SIGINT', () => {
    console.log('\n正在关闭...');
    ssdp.stop();
    dlna.stop();
    player.stop();
    airplay.stop();
    process.exit(0);
  });
}

main().catch((e) => { console.error(e); process.exit(1); });
