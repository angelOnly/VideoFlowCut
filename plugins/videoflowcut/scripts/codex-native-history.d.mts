export type NativeDispatchIdentity = { sessionId: string; childId: string; agentId: string; callId: string };
export function nativeDispatchIdentity(input: { sessionId: string; turnId?: string; at: string; ticket: string;
  taskName: string; agentId: string }): Promise<NativeDispatchIdentity | undefined>;
export function nativeFinalReachedRoot(input: { sessionId: string; childId: string; turnId: string; at: string }): Promise<string | undefined>;
