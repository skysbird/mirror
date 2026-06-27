import * as dgram from 'dgram';
import { getLocalIP } from '../utils';

const SSDP_ADDR = '239.255.255.250';
const SSDP_PORT = 1900;

const NT_TYPES = [
  'upnp:rootdevice',
  'urn:schemas-upnp-org:device:MediaRenderer:1',
  'urn:schemas-upnp-org:service:AVTransport:1',
  'urn:schemas-upnp-org:service:RenderingControl:1',
  'urn:schemas-upnp-org:service:ConnectionManager:1',
  'urn:dial-multiscreen-org:service:dial:1',
];

export class SSDPServer {
  private sock!: dgram.Socket;
  private respSock!: dgram.Socket;
  private timer?: NodeJS.Timeout;

  constructor(private uuid: string, private httpPort: number) {}

  start() {
    const localIP = getLocalIP();

    // 回复专用 socket：绑定到本机真实 IP:1900
    // 关键：从此 socket 发送的单播响应，源 IP = 192.168.2.x（非多播地址）
    // 若用绑定到 239.255.255.250 的 sock 发单播，源 IP 会是 239.255.255.250，手机会拒绝
    this.respSock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.respSock.on('error', (e) => console.error('[SSDP resp]', e.message));
    this.respSock.bind(SSDP_PORT, localIP, () => {
      console.log(`[SSDP] 回复 socket 就绪 ${localIP}:${SSDP_PORT}`);
    });

    // 接收多播 M-SEARCH 的 socket：必须绑定到多播地址（macOS/BSD 要求）
    this.sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock.on('error', (e) => console.error('[SSDP]', e.message));
    this.sock.on('message', (msg, rinfo) => {
      const s = msg.toString();
      console.log(`[SSDP] 收到来自 ${rinfo.address}:${rinfo.port} 的包: ${s.split('\r\n')[0]}`);
      if (s.startsWith('M-SEARCH')) this.onSearch(s, rinfo);
    });

    this.sock.bind(SSDP_PORT, SSDP_ADDR, () => {
      try { this.sock.addMembership(SSDP_ADDR, localIP); } catch (e) {
        console.error('[SSDP] addMembership 失败:', (e as Error).message);
        try { this.sock.addMembership(SSDP_ADDR); } catch {}
      }
      console.log(`[SSDP] 监听 ${SSDP_PORT} (${SSDP_ADDR})，本机 ${localIP}`);
      this.notify('alive');
      setTimeout(() => this.notify('alive'), 1000);
      setTimeout(() => this.notify('alive'), 3000);
    });

    this.timer = setInterval(() => this.notify('alive'), 2 * 60 * 1000);
  }

  private location() {
    return `http://${getLocalIP()}:${this.httpPort}/description.xml`;
  }

  private usn(type: string) {
    return type === `uuid:${this.uuid}` ? type : `uuid:${this.uuid}::${type}`;
  }

  private onSearch(msg: string, rinfo: dgram.RemoteInfo) {
    const headers: Record<string, string> = {};
    for (const line of msg.split('\r\n').slice(1)) {
      const m = line.match(/^([^:]+):\s*(.*)$/);
      if (m) headers[m[1].toUpperCase()] = m[2].trim();
    }
    const st = headers['ST'] ?? '';
    const mx = parseInt(headers['MX'] ?? '2');
    if (!st) return;

    console.log(`[SSDP] ST=${JSON.stringify(st)} from ${rinfo.address}`);
    const all = ['ssdp:all', `uuid:${this.uuid}`, ...NT_TYPES];
    const respond = st === 'ssdp:all' ? [`uuid:${this.uuid}`, ...NT_TYPES] : (all.includes(st) ? [st] : []);
    if (!respond.length) {
      console.log(`[SSDP] ST 不匹配，跳过`);
      return;
    }

    const localIP = getLocalIP();
    console.log(`[SSDP] 回复 M-SEARCH -> ${rinfo.address}:${rinfo.port} (${respond.length} 条)`);
    for (const type of respond) {
      const isDialST = type.includes('dial-multiscreen');
      const pkt = isDialST
        ? lines(
            'HTTP/1.1 200 OK',
            'CACHE-CONTROL: max-age=1800',
            `DATE: ${new Date().toUTCString()}`,
            `LOCATION: ${this.location()}`,
            `APPLICATION-URL: http://${localIP}:${this.httpPort}/apps`,
            'EXT:',
            `ST: ${type}`,
            `USN: ${this.usn(type)}`,
            'SERVER: Node.js/1.0 UPnP/1.0 Mirror/1.0',
          )
        : lines(
            'HTTP/1.1 200 OK',
            'CACHE-CONTROL: max-age=1800',
            `DATE: ${new Date().toUTCString()}`,
            `LOCATION: ${this.location()}`,
            'EXT:',
            `ST: ${type}`,
            `USN: ${this.usn(type)}`,
            'SERVER: Node.js/1.0 UPnP/1.0 Mirror/1.0',
          );
      const delay = Math.random() * Math.min(mx * 500, 200);
      setTimeout(() => {
        // 使用绑定到本机真实 IP 的 respSock 发送，确保源 IP = 192.168.2.x
        this.respSock.send(pkt, rinfo.port, rinfo.address, (err) => {
          if (err) console.error(`[SSDP] 回复失败 ${rinfo.address}:${rinfo.port}`, err.message);
          else console.log(`[SSDP] 回复已发(local:1900) -> ${rinfo.address}:${rinfo.port} ST:${type}`);
        });
      }, delay);
    }
  }

  private notify(nts: 'alive' | 'byebye') {
    const loc = this.location();
    const allTypes = [`uuid:${this.uuid}`, ...NT_TYPES];
    const localIP = getLocalIP();
    const s = dgram.createSocket({ type: 'udp4' });
    s.bind(0, localIP, () => {
      s.setMulticastTTL(4);
      try { s.setMulticastInterface(localIP); } catch {}
      let i = 0;
      const send = () => {
        if (i >= allTypes.length) { s.close(); return; }
        const type = allTypes[i++];
        const pkt = lines(
          'NOTIFY * HTTP/1.1',
          `HOST: ${SSDP_ADDR}:${SSDP_PORT}`,
          'CACHE-CONTROL: max-age=1800',
          `LOCATION: ${loc}`,
          `NT: ${type}`,
          `NTS: ssdp:${nts}`,
          'SERVER: Node.js/1.0 UPnP/1.0 Mirror/1.0',
          `USN: ${this.usn(type)}`,
        );
        s.send(pkt, SSDP_PORT, SSDP_ADDR, () => setTimeout(send, 80));
      };
      send();
    });
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    try { this.notify('byebye'); } catch {}
    setTimeout(() => {
      try { this.sock.close(); } catch {}
      try { this.respSock.close(); } catch {}
    }, 500);
  }
}

function lines(...parts: string[]): Buffer {
  return Buffer.from(parts.join('\r\n') + '\r\n\r\n');
}
