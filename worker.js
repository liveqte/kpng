// 判断代理目标 URL 的路径中是否含独立的 "v1" 路径段。
// 覆盖 OpenAI 兼容 API（/v1/chat/completions、/v1/responses、/v1/models 等），
// 也兼容带厂商前缀的形态（如 /compatible-mode/v1/chat/completions）；
// 仅匹配路径段，不匹配主机名（v1.example.com）与查询串（?api-version=v1）。
function hasV1TargetPath(pathname) {
  const marker = '/kisamaproxy/';
  const markerIndex = pathname.indexOf(marker);
  if (markerIndex === -1) return false;
  let targetPart = pathname.substring(markerIndex + marker.length);
  if (targetPart.startsWith('https:/') && !targetPart.startsWith('https://')) {
    targetPart = 'https://' + targetPart.substring(7);
  } else if (targetPart.startsWith('http:/') && !targetPart.startsWith('http://')) {
    targetPart = 'http://' + targetPart.substring(6);
  } else if (!targetPart.startsWith('http://') && !targetPart.startsWith('https://')) {
    targetPart = 'https://' + targetPart;
  }
  try {
    return new URL(targetPart).pathname.split('/')
      .some((seg) => seg.toLowerCase() === 'v1');
  } catch {
    return false;
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 1. 基础合规检查（api 子串 或 OpenAI 兼容 /v1 路径段）
    if (!url.pathname.includes('api') && !url.search.includes('api') && !hasV1TargetPath(url.pathname)) {
      return new Response(null, { status: 444 });
    }

    // 全局 CORS 头配置（与 Kisama Agent Go 版 kisamaProxyCORSHeaders 保持一致）
    // Expose-Headers：ETag 不在 CORS 安全响应头白名单内，不显式暴露时跨域 JS 读不到，
    // WebDAV 乐观锁（读取 ETag → 后续请求带 If-Match）无法成立
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK, HEAD',
      'Access-Control-Allow-Headers': 'authorization,DNT,User-Agent,X-Requested-With,If-Modified-Since,Cache-Control,Content-Type,Range,x-nonce,x-timestamp,x-auth-token,x-aes-encrypted,x-dl-enc,x-file-path,x-file-name,x-chunk-id,x-total-chunks,Depth,Destination,Overwrite,If,If-Match,If-None-Match,Lock-Token,Timeout,Dav,Prefer,Brief,Compliance-Class',
      'Access-Control-Expose-Headers': 'ETag, Location, Content-Location, DAV, Lock-Token, x-encrypted, x-agent-version, x-file-size, x-original-path',
    };

    // 2. 处理 OPTIONS 预检请求
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders,
          'Access-Control-Max-Age': '1728000',
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': '0',
        },
      });
    }

    // 3. 🎯 基于原始 URL 字符串切片，防止斜杠压缩变形
    const rawUrl = request.url;
    const marker = '/kisamaproxy/';
    const markerIndex = rawUrl.indexOf(marker);
    
    if (markerIndex === -1) {
      return new Response('Invalid Proxy URL Structure', { status: 400 });
    }

    let targetPart = rawUrl.substring(markerIndex + marker.length);

    // 自动兼容并修复被压缩的单斜杠路径
    if (targetPart.startsWith('https:/') && !targetPart.startsWith('https://')) {
      targetPart = 'https://' + targetPart.substring(7);
    } else if (targetPart.startsWith('http:/') && !targetPart.startsWith('http://')) {
      targetPart = 'http://' + targetPart.substring(6);
    } else if (!targetPart.startsWith('http://') && !targetPart.startsWith('https://')) {
      targetPart = 'https://' + targetPart;
    }

    // 🚨 规则1：Cloudflare fetch 强制要求 WebSocket 必须依然使用 http/https 协议！
    const targetUrlObj = new URL(targetPart);
    const host = targetUrlObj.host;
    const targetUrl = targetUrlObj.toString();

    // 4. 准备请求头，严格遵守 Nginx 逻辑：只去掉不想暴露的，保留协议必需的
    const newHeaders = new Headers(request.headers);
    newHeaders.delete('origin');
    newHeaders.delete('referer');
    newHeaders.set('host', host);

    // 透传真实 IP
    const clientIP = request.headers.get('CF-Connecting-IP') || '';
    if (clientIP) {
      newHeaders.set('X-Real-IP', clientIP);
      newHeaders.set('X-Forwarded-For', clientIP);
    }
    // 强制协议为提取到的原始协议 (http 或 https)
    newHeaders.set('X-Forwarded-Proto', targetUrlObj.protocol.replace(':', ''));

    // 准备 fetch 的初始化参数（避免 GET 请求带 body 导致 CF 报错）
    const fetchInit = {
      method: request.method,
      headers: newHeaders,
      redirect: 'manual'
    };
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      fetchInit.body = request.body;
    }

    // 5. 🚀 发起真正的原生转发
    try {
      const response = await fetch(targetUrl, fetchInit);

      // 🚨 规则2：如果上游同意升级为 WebSocket (101 状态码)
      // 绝对不能修改它的 Headers！必须将这个原始 Response 直接 return 给客户端
      // Cloudflare 底层 C++ 会识别出 101 并自动在两端架设 TCP 隧道（行为等同于 Nginx proxy_pass）
      if (response.status === 101) {
        return response;
      }

      // ==========================================
      // 🌐 普通 HTTP 响应（非 WebSocket）处理
      // ==========================================
      const modifiedHeaders = new Headers(response.headers);
      modifiedHeaders.delete('Access-Control-Allow-Origin');
      modifiedHeaders.delete('Access-Control-Allow-Methods');
      modifiedHeaders.delete('Access-Control-Allow-Headers');

      for (const [key, value] of Object.entries(corsHeaders)) {
        modifiedHeaders.set(key, value);
      }

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: modifiedHeaders,
      });

    } catch (err) {
      return new Response(`Proxy Error: ${err.message}`, { status: 502 });
    }
  },
};
