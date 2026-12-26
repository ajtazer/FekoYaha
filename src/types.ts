import type { UploadBudget } from './budget';

// Environment bindings
export interface Env {
  ROOMS: DurableObjectNamespace;
  UPLOADS: DurableObjectNamespace<UploadBudget>;
  BUCKET: R2Bucket;
  KV: KVNamespace;
  JOIN_LIMITER: RateLimit;
  WRITE_LIMITER: RateLimit;
  MESSAGE_LIMITER: RateLimit;
  // Set by the owner: npx wrangler secret put ADMIN_PASSWORD
  ADMIN_PASSWORD?: string;
}

// Room metadata
export interface RoomMetadata {
  keyword: string;
  createdAt: number;
  lastActiveAt: number;
  // When the room deletes itself. Most rooms don't.
  burnsAt?: number;
  settings: RoomSettings;
}

export interface RoomSettings {
  maxMessages: number;
  maxFileSizeMB: number;
}

// Message types
export type MessageType = 'text' | 'image' | 'video' | 'audio' | 'pdf' | 'file' | 'system';

export interface Sender {
  nickname: string;
  color: string;
  // The same for everything one browser sends to a room. Older messages have none.
  id?: string;
}

export interface Message {
  id: string;
  type: MessageType;
  content: string;
  sender: Sender;
  timestamp: number;
  // File messages only: original file name and size in bytes.
  name?: string;
  size?: number;
}

// WebSocket message payloads
export interface WSMessage {
  type: 'join' | 'leave' | 'message' | 'history' | 'delete' | 'removed' | 'users' | 'error' | 'room-info' | 'room-status' | 'ping' | 'pong';
  payload?: unknown;
}

export interface JoinPayload {
  nickname: string;
  color: string;
}

// What clients send. Everything is untrusted and validated by the room.
export interface MessagePayload {
  id?: unknown;
  type?: unknown;
  content?: unknown;
  name?: unknown;
  size?: unknown;
}

export interface HistoryPayload {
  messages: Message[];
  // The sender ID of whoever this is sent to.
  you?: string;
}

export interface UsersPayload {
  users: Sender[];
  count: number;
}

export interface RoomInfoPayload {
  exists: boolean;
  keyword: string;
  createdAt?: number;
  messageCount?: number;
  isLocked?: boolean;
  // False when the room is private and the request didn't come with its key.
  mayEnter?: boolean;
}

export interface ErrorPayload {
  message: string;
  code?: string;
  // The message this is about, when it is about one.
  id?: string;
}

// Upload request/response
export interface UploadRequest {
  filename: string;
  contentType: string;
  size: number;
}

export interface UploadResponse {
  uploadUrl: string;
  fileUrl: string;
  key: string;
}
