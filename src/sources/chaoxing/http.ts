/** 学习通请求共用的 UA 与超时，避免登录客户端和作业客户端各写一份。 */
export const CHAOXING_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
