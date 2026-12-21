interface AuthStore {
  currentUser: unknown;
  getWorkspaceAuthToken(): Promise<string | undefined>;
}

interface ApiKeyStore {
  getApiKey(): string | null;
}

interface WorkspaceStore {
  activeWorkspaceId: string | null;
  workspaceTransitionGeneration: number;
}

interface HostStore {
  _p?: { _s: Map<string, unknown> };
}

interface DesktopAuthBridge {
  getPartnerNodeToken?(workspaceId: string): Promise<string | null | undefined>;
}

export async function comfyAccountAuth(host: HostStore, required = false, preferPartnerToken = false) {
  // extensionManager is the host's workspace Pinia store; auth lives in the same registry.
  const stores = host._p?._s;
  const auth = stores?.get('auth') as AuthStore | undefined;
  const keys = stores?.get('apiKeyAuth') as ApiKeyStore | undefined;
  const workspace = stores?.get('teamWorkspace') as WorkspaceStore | undefined;
  if (!auth?.getWorkspaceAuthToken || !keys?.getApiKey || !workspace) throw new Error('无法读取 ComfyUI 登录状态，请刷新页面后重试');

  const user = auth.currentUser, key = keys.getApiKey();
  const workspaceId = workspace.activeWorkspaceId, generation = workspace.workspaceTransitionGeneration;
  let token = await auth.getWorkspaceAuthToken();
  const assertCurrent = () => {
    if (user !== auth.currentUser || key !== keys.getApiKey() || (workspaceId !== null &&
        (workspaceId !== workspace.activeWorkspaceId || generation !== workspace.workspaceTransitionGeneration))) {
      throw new Error('账户或工作区已切换，请重新提交');
    }
  };
  assertCurrent();
  const bridge = (globalThis as typeof globalThis & { __comfyDesktop2?: { Auth?: DesktopAuthBridge } })
    .__comfyDesktop2?.Auth;
  const partnerWorkspace = workspace.activeWorkspaceId;
  const partnerGeneration = workspace.workspaceTransitionGeneration;
  if (preferPartnerToken && token && partnerWorkspace && bridge?.getPartnerNodeToken) {
    const partnerToken = await bridge.getPartnerNodeToken(partnerWorkspace).catch(() => null);
    assertCurrent();
    if (partnerWorkspace !== workspace.activeWorkspaceId || partnerGeneration !== workspace.workspaceTransitionGeneration) {
      throw new Error('账户或工作区已切换，请重新提交');
    }
    token = partnerToken || token;
  }
  if (required && !token && !key) throw new Error('请先登录 Comfy 账户，GPT 文本生成使用 Comfy 积分');
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  else if (key) headers['X-API-Key'] = key;
  return { headers, assertCurrent, token, key };
}

export async function comfySubmissionOptions(host: HostStore, options: RequestInit, recover = false): Promise<RequestInit> {
  const body = typeof options.body === 'string' ? JSON.parse(options.body) : null;
  const jobs = body?.jobs as Array<{ input?: { config?: { provider?: string; kind?: string } } }> | undefined;
  const comfyJobs = jobs?.filter(job => job.input?.config?.provider === 'comfy');
  if (recover ? body?.comfyVideo !== true : !comfyJobs?.length) return options;
  const usePartnerToken = recover || !!comfyJobs?.every(job => job.input?.config?.kind === 'video');
  const { token, key } = await comfyAccountAuth(host, false, usePartnerToken);
  if (!token && !key && !recover && comfyJobs?.some(job => job.input?.config?.kind === 'video')) {
    throw new Error('请登录 ComfyUI 后重试视频生成，或配置 API Key 后重试');
  }
  const headers = new Headers(options.headers);
  headers.delete('X-DAELAB-Comfy-Token');
  headers.delete('X-DAELAB-Comfy-Key');
  if (token) headers.set('X-DAELAB-Comfy-Token', token);
  if (key) headers.set('X-DAELAB-Comfy-Key', key);
  return { ...options, headers };
}
