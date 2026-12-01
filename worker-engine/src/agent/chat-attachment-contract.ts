/** Named server-side intent and staged metadata shared by upload, turn, and sync boundaries. */
export const CHAT_ATTACHMENT_UPLOAD_PURPOSE = "chat_attachment";
export const CHAT_ATTACHMENT_READY_METADATA_KEY = "chat_attachment_ready";
export const CHAT_ATTACHMENT_CHECKSUM_METADATA_KEY = "chat_attachment_checksum_sha256";
/** The durable user message a staged attachment is reserved for; written at reservation, read by file serving. */
export const CHAT_ATTACHMENT_SESSION_ID_METADATA_KEY = "chat_attachment_session_id";
export const CHAT_ATTACHMENT_MESSAGE_ID_METADATA_KEY = "chat_attachment_message_id";
