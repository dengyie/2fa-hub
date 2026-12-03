// One-Mail 外部发信客户端：仅用于忘记密码验证码邮件
// 契约见 One-Mail worker `POST /external/api/send_mail`：地址 JWT 放 body.token（免 header 鉴权），
// 失败 fail-closed —— 发不出邮件时 forgot-password 返回错误，绝不静默放行。
import { config } from './config.js';

export function mailSendingEnabled() {
  return Boolean(config.onemailSendUrl && config.onemailSendToken && config.onemailFrom);
}

/** 发送纯文本邮件；网络/业务失败一律抛错（调用方决定如何呈现） */
export async function sendMail({ to, subject, text }) {
  const res = await fetch(config.onemailSendUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-one-mail-client': '2fa-hub',
    },
    body: JSON.stringify({
      token: config.onemailSendToken,
      from_name: '2fa-hub',
      to_mail: to,
      subject,
      content: text,
      is_html: false,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(`one-mail send failed: HTTP ${res.status}`);
  }
  const data = await res.json().catch(() => null);
  // One-Mail 成功响应含 messageId / errno==0；宽松兼容仅判 HTTP 2xx + 非 error 形状
  if (data && typeof data === 'object' && data.errno !== undefined && data.errno !== 0) {
    throw new Error(`one-mail send failed: errno ${data.errno}`);
  }
  return data;
}
