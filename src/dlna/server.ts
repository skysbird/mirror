import * as http from 'http';
import { EventEmitter } from 'events';
import { getLocalIP } from '../utils';
import { AVT_SCPD, RC_SCPD, CM_SCPD } from './scpd';

const SINK_PROTOCOLS = [
  'http-get:*:video/mp4:*',
  'http-get:*:video/mpeg:*',
  'http-get:*:video/x-msvideo:*',
  'http-get:*:video/quicktime:*',
  'http-get:*:video/x-matroska:*',
  'http-get:*:video/webm:*',
  'http-get:*:video/ogg:*',
  'http-get:*:audio/mpeg:*',
  'http-get:*:audio/mp4:*',
  'http-get:*:audio/ogg:*',
  'http-get:*:audio/flac:*',
  'rtsp-rtp-udp:*:video/mpeg:*',
].join(',');

interface State {
  transportState: string;
  uri: string;
  metadata: string;
  volume: number;
  mute: boolean;
}

interface Subscription {
  sid: string;
  callback: string;
  service: string;
  seq: number;
  timeout: NodeJS.Timeout;
}

export class DLNAServer extends EventEmitter {
  private srv: http.Server;
  private subs = new Map<string, Subscription>();
  private state: State = {
    transportState: 'STOPPED',
    uri: '',
    metadata: '',
    volume: 100,
    mute: false,
  };

  constructor(private uuid: string, private port: number) {
    super();
    this.srv = http.createServer((req, res) => this.dispatch(req, res));
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.srv.on('error', reject);
      this.srv.listen(this.port, () => {
        console.log(`[DLNA] HTTP 服务端口 ${this.port}`);
        resolve();
      });
    });
  }

  // ---- DIAL REST API ----

  private dialGet(req: http.IncomingMessage, res: http.ServerResponse) {
    // 从 URL 提取 app 名，例如 /apps/YouTube → YouTube
    const appName = (req.url ?? '').replace(/^\/apps\/?/, '').split('/')[0] || 'Mirror';
    const isRunning = this.state.transportState === 'PLAYING';
    const body = `<?xml version="1.0" encoding="UTF-8"?>
<service xmlns="urn:dial-multiscreen-org:schemas:dial" dialVer="1.7">
  <name>${appName}</name>
  <options allowStop="true"/>
  <state>${isRunning ? 'running' : 'stopped'}</state>${isRunning ? '\n  <link rel="run" href="run"/>' : ''}
</service>`;
    res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(body);
  }

  private dialPost(req: http.IncomingMessage, res: http.ServerResponse) {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      console.log(`[DIAL] 收到投屏请求 URL=${req.url} body=${body.slice(0, 200)}`);
      // body 可能是纯 URL、JSON 或 url-encoded
      let uri = '';
      try { uri = JSON.parse(body).url ?? JSON.parse(body).uri ?? ''; } catch {}
      if (!uri) {
        const m = body.match(/(?:url|uri|v)=([^&\s]+)/i);
        uri = m ? decodeURIComponent(m[1]) : body.trim();
      }
      if (uri) {
        this.state.uri = uri;
        this.state.transportState = 'PLAYING';
        this.emit('play', uri, '');
        console.log(`[DIAL] 播放: ${uri}`);
        res.writeHead(201, {
          'Location': `${req.url}/run`,
          'Access-Control-Allow-Origin': '*',
        });
      } else {
        res.writeHead(400, { 'Access-Control-Allow-Origin': '*' });
      }
      res.end();
    });
  }

  private dialDelete(_req: http.IncomingMessage, res: http.ServerResponse) {
    this.state.transportState = 'STOPPED';
    this.emit('stop');
    res.writeHead(200, { 'Access-Control-Allow-Origin': '*' });
    res.end();
  }

  stop() { this.srv.close(); }

  private dispatch(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = req.url ?? '/';
    const method = req.method ?? 'GET';
    const from = req.socket.remoteAddress ?? '?';
    if (!url.includes('favicon')) console.log(`[HTTP] ${method} ${url} from ${from}`);

    const ip = getLocalIP();
    const appUrl = `http://${ip}:${this.port}/apps`;

    if (method === 'GET') {
      if (url === '/description.xml') {
        // DIAL 协议要求在 HTTP 响应头里带 Application-URL
        res.setHeader('Application-URL', appUrl);
        res.setHeader('Access-Control-Allow-Origin', '*');
        return xml(res, this.deviceXML());
      }
      if (url === '/avt.xml') return xml(res, AVT_SCPD);
      if (url === '/rc.xml')  return xml(res, RC_SCPD);
      if (url === '/cm.xml')  return xml(res, CM_SCPD);
      if (url === '/dial.xml') return xml(res, DIAL_SCPD);
      // DIAL: GET /apps/<name> 返回 app 状态
      if (url.startsWith('/apps')) return this.dialGet(req, res);
    }
    if (method === 'POST') {
      if (url.startsWith('/apps')) return this.dialPost(req, res);
      return this.soap(req, res, url);
    }
    if (method === 'DELETE') return this.dialDelete(req, res);
    if (method === 'SUBSCRIBE' || method === 'UNSUBSCRIBE') return this.sub(req, res);
    if (method === 'OPTIONS') {
      res.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,DELETE' });
      return res.end();
    }

    res.writeHead(404); res.end();
  }

  private soap(req: http.IncomingMessage, res: http.ServerResponse, url: string) {
    let body = '';
    req.on('data', d => body += d);
    req.on('end', () => {
      const soapAction = ((req.headers['soapaction'] as string) ?? '').replace(/"/g, '');
      const action = soapAction.split('#')[1] ?? '';
      console.log(`[DLNA] SOAP ${url} action=${action} from ${req.socket.remoteAddress}`);
      try {
        if (url.includes('/avt'))  return this.avt(action, body, res);
        if (url.includes('/rc'))   return this.rc(action, body, res);
        if (url.includes('/cm'))   return this.cm(action, body, res);
      } catch (e) {
        console.error('[DLNA] SOAP error', e);
        res.writeHead(500); res.end();
      }
      res.writeHead(404); res.end();
    });
  }

  private sub(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = req.url ?? '';
    const method = req.method ?? '';
    const service = url.includes('/avt') ? 'AVTransport' : url.includes('/rc') ? 'RenderingControl' : 'ConnectionManager';

    if (method === 'UNSUBSCRIBE') {
      const sid = req.headers['sid'] as string;
      if (sid && this.subs.has(sid)) {
        clearTimeout(this.subs.get(sid)!.timeout);
        this.subs.delete(sid);
        console.log(`[DLNA] UNSUBSCRIBE ${service} SID=${sid}`);
      }
      res.writeHead(200);
      return res.end();
    }

    // SUBSCRIBE
    const existingSid = req.headers['sid'] as string;
    const callbackHdr = (req.headers['callback'] as string) ?? '';
    const callbackMatch = callbackHdr.match(/<([^>]+)>/);
    const callback = callbackMatch ? callbackMatch[1] : '';
    const timeoutSec = 1800;

    let sid: string;
    if (existingSid && this.subs.has(existingSid)) {
      // 续订
      sid = existingSid;
      const sub = this.subs.get(sid)!;
      clearTimeout(sub.timeout);
      sub.timeout = setTimeout(() => this.subs.delete(sid), timeoutSec * 1000);
      console.log(`[DLNA] SUBSCRIBE 续订 ${service} SID=${sid}`);
    } else {
      // 新订阅
      sid = `uuid:${this.uuid}-${service}-${Date.now().toString(36)}`;
      const sub: Subscription = {
        sid, callback, service, seq: 0,
        timeout: setTimeout(() => this.subs.delete(sid), timeoutSec * 1000),
      };
      this.subs.set(sid, sub);
      console.log(`[DLNA] SUBSCRIBE 新订阅 ${service} callback=${callback} SID=${sid}`);
      // 发送初始事件通知
      if (callback) setTimeout(() => this.sendEvent(sub), 100);
    }

    res.writeHead(200, {
      SID: sid,
      Timeout: `Second-${timeoutSec}`,
      Server: 'Node.js/1.0 UPnP/1.0 Mirror/1.0',
    });
    res.end();
  }

  /** 向订阅者发送 UPnP 事件通知 */
  private sendEvent(sub: Subscription) {
    const s = this.state;
    let props = '';
    if (sub.service === 'AVTransport') {
      props = `<TransportState val="${s.transportState}"/>` +
        `<TransportStatus val="OK"/>` +
        `<TransportPlaySpeed val="1"/>` +
        `<CurrentTrackURI val="${esc(s.uri)}"/>` +
        `<AVTransportURI val="${esc(s.uri)}"/>` +
        `<CurrentTrackMetaData val="${esc(s.metadata)}"/>`;
    } else if (sub.service === 'RenderingControl') {
      props = `<Volume channel="Master" val="${s.volume}"/>` +
        `<Mute channel="Master" val="${s.mute ? 1 : 0}"/>`;
    } else {
      props = `<SourceProtocolInfo val=""/>` +
        `<SinkProtocolInfo val="${SINK_PROTOCOLS}"/>`;
    }
    const body = `<?xml version="1.0" encoding="utf-8"?>
<e:propertyset xmlns:e="urn:schemas-upnp-org:event-1-0">
  <e:property><LastChange>&lt;Event xmlns=&quot;urn:schemas-upnp-org:metadata-1-0/${sub.service === 'AVTransport' ? 'AVT/' : sub.service === 'RenderingControl' ? 'RCS/' : 'CM/'}&quot;&gt;
    &lt;InstanceID val=&quot;0&quot;&gt;${props.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}&lt;/InstanceID&gt;
  &lt;/Event&gt;</LastChange></e:property>
</e:propertyset>`;

    const url = new URL(sub.callback);
    const options: http.RequestOptions = {
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: 'NOTIFY',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        NT: 'upnp:event',
        NTS: 'upnp:propchange',
        SID: sub.sid,
        SEQ: String(sub.seq++),
      },
    };
    const r = http.request(options, () => {});
    r.on('error', () => {});
    r.end(body);
  }

  /** 状态变更时通知所有相关订阅者 */
  private notifySubscribers(service: string) {
    for (const sub of this.subs.values()) {
      if (sub.service === service && sub.callback) this.sendEvent(sub);
    }
  }

  // ---- AVTransport ----

  private avt(action: string, body: string, res: http.ServerResponse) {
    const s = this.state;
    switch (action) {
      case 'SetAVTransportURI': {
        s.uri = xml_get(body, 'CurrentURI');
        s.metadata = xml_get(body, 'CurrentURIMetaData');
        s.transportState = 'STOPPED';
        this.emit('setUri', s.uri, s.metadata);
        this.notifySubscribers('AVTransport');
        console.log(`[DLNA] SetURI: ${s.uri}`);
        return soap_ok(res, 'AVTransport', action, '');
      }
      case 'Play': {
        s.transportState = 'PLAYING';
        this.emit('play', s.uri, s.metadata);
        this.notifySubscribers('AVTransport');
        return soap_ok(res, 'AVTransport', action, '');
      }
      case 'Stop': {
        s.transportState = 'STOPPED';
        this.emit('stop');
        this.notifySubscribers('AVTransport');
        return soap_ok(res, 'AVTransport', action, '');
      }
      case 'Pause': {
        s.transportState = 'PAUSED_PLAYBACK';
        this.emit('pause');
        this.notifySubscribers('AVTransport');
        return soap_ok(res, 'AVTransport', action, '');
      }
      case 'Seek': {
        this.emit('seek', xml_get(body, 'Target'));
        return soap_ok(res, 'AVTransport', action, '');
      }
      case 'GetTransportInfo':
        return soap_ok(res, 'AVTransport', action, `
          <CurrentTransportState>${s.transportState}</CurrentTransportState>
          <CurrentTransportStatus>OK</CurrentTransportStatus>
          <CurrentSpeed>1</CurrentSpeed>`);
      case 'GetPositionInfo':
        return soap_ok(res, 'AVTransport', action, `
          <Track>1</Track>
          <TrackDuration>00:00:00</TrackDuration>
          <TrackMetaData>${esc(s.metadata)}</TrackMetaData>
          <TrackURI>${esc(s.uri)}</TrackURI>
          <RelTime>00:00:00</RelTime>
          <AbsTime>00:00:00</AbsTime>
          <RelCount>2147483647</RelCount>
          <AbsCount>2147483647</AbsCount>`);
      case 'GetMediaInfo':
        return soap_ok(res, 'AVTransport', action, `
          <NrTracks>1</NrTracks>
          <MediaDuration>00:00:00</MediaDuration>
          <CurrentURI>${esc(s.uri)}</CurrentURI>
          <CurrentURIMetaData>${esc(s.metadata)}</CurrentURIMetaData>
          <NextURI>NOT_IMPLEMENTED</NextURI>
          <NextURIMetaData>NOT_IMPLEMENTED</NextURIMetaData>
          <PlayMedium>NETWORK</PlayMedium>
          <RecordMedium>NOT_IMPLEMENTED</RecordMedium>
          <WriteStatus>NOT_IMPLEMENTED</WriteStatus>`);
      case 'GetDeviceCapabilities':
        return soap_ok(res, 'AVTransport', action, `
          <PlayMedia>NONE,NETWORK</PlayMedia>
          <RecMedia>NOT_IMPLEMENTED</RecMedia>
          <RecQualityModes>NOT_IMPLEMENTED</RecQualityModes>`);
      default:
        return soap_ok(res, 'AVTransport', action, '');
    }
  }

  // ---- RenderingControl ----

  private rc(action: string, body: string, res: http.ServerResponse) {
    const s = this.state;
    switch (action) {
      case 'SetVolume': {
        s.volume = parseInt(xml_get(body, 'DesiredVolume') || '100');
        this.emit('volume', s.volume, s.mute);
        this.notifySubscribers('RenderingControl');
        return soap_ok(res, 'RenderingControl', action, '');
      }
      case 'GetVolume':
        return soap_ok(res, 'RenderingControl', action, `<CurrentVolume>${s.volume}</CurrentVolume>`);
      case 'SetMute': {
        s.mute = xml_get(body, 'DesiredMute') === '1';
        this.emit('volume', s.volume, s.mute);
        this.notifySubscribers('RenderingControl');
        return soap_ok(res, 'RenderingControl', action, '');
      }
      case 'GetMute':
        return soap_ok(res, 'RenderingControl', action, `<CurrentMute>${s.mute ? 1 : 0}</CurrentMute>`);
      default:
        return soap_ok(res, 'RenderingControl', action, '');
    }
  }

  // ---- ConnectionManager ----

  private cm(action: string, _body: string, res: http.ServerResponse) {
    switch (action) {
      case 'GetProtocolInfo':
        return soap_ok(res, 'ConnectionManager', action, `<Source></Source><Sink>${SINK_PROTOCOLS}</Sink>`);
      case 'GetCurrentConnectionIDs':
        return soap_ok(res, 'ConnectionManager', action, '<ConnectionIDs>0</ConnectionIDs>');
      case 'GetCurrentConnectionInfo':
        return soap_ok(res, 'ConnectionManager', action, `
          <RcsID>0</RcsID><AVTransportID>0</AVTransportID>
          <ProtocolInfo></ProtocolInfo><PeerConnectionManager></PeerConnectionManager>
          <PeerConnectionID>-1</PeerConnectionID>
          <Direction>Input</Direction><Status>OK</Status>`);
      default:
        return soap_ok(res, 'ConnectionManager', action, '');
    }
  }

  // ---- device description ----

  private deviceXML(): string {
    const ip = getLocalIP();
    return `<?xml version="1.0" encoding="utf-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <URLBase>http://${ip}:${this.port}</URLBase>
  <device>
    <deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType>
    <friendlyName>Mac Mirror</friendlyName>
    <manufacturer>Mirror</manufacturer>
    <modelName>Mirror</modelName>
    <modelNumber>1.0</modelNumber>
    <UDN>uuid:${this.uuid}</UDN>
    <serviceList>
      <service>
        <serviceType>urn:dial-multiscreen-org:service:dial:1</serviceType>
        <serviceId>urn:dial-multiscreen-org:serviceId:dial</serviceId>
        <SCPDURL>/dial.xml</SCPDURL>
        <controlURL>/dial/control</controlURL>
        <eventSubURL>/dial/event</eventSubURL>
      </service>
      <service>
        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:AVTransport</serviceId>
        <SCPDURL>/avt.xml</SCPDURL>
        <controlURL>/avt/control</controlURL>
        <eventSubURL>/avt/event</eventSubURL>
      </service>
      <service>
        <serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:RenderingControl</serviceId>
        <SCPDURL>/rc.xml</SCPDURL>
        <controlURL>/rc/control</controlURL>
        <eventSubURL>/rc/event</eventSubURL>
      </service>
      <service>
        <serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType>
        <serviceId>urn:upnp-org:serviceId:ConnectionManager</serviceId>
        <SCPDURL>/cm.xml</SCPDURL>
        <controlURL>/cm/control</controlURL>
        <eventSubURL>/cm/event</eventSubURL>
      </service>
    </serviceList>
  </device>
</root>`;
  }
}

// ---- helpers ----

function xml(res: http.ServerResponse, body: string) {
  res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8' });
  res.end(body);
}

function soap_ok(res: http.ServerResponse, svc: string, action: string, inner: string) {
  const ns = `urn:schemas-upnp-org:service:${svc}:1`;
  xml(res, `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"
            s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">
  <s:Body>
    <u:${action}Response xmlns:u="${ns}">${inner}</u:${action}Response>
  </s:Body>
</s:Envelope>`);
}

function xml_get(xml: string, tag: string): string {
  return (xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\/${tag}>`, 'i'))?.[1] ?? '').trim();
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const DIAL_SCPD = `<?xml version="1.0" encoding="utf-8"?>
<scpd xmlns="urn:schemas-upnp-org:service-1-0">
  <specVersion><major>1</major><minor>0</minor></specVersion>
  <actionList/>
  <serviceStateTable/>
</scpd>`;
