import mongoose, { Schema, Document, Types } from "mongoose";

export interface ChatMessageDocument extends Document {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  userId: Types.ObjectId;
  /** Sender's name at the time, so history renders without a lookup. */
  userName: string;
  text: string;
  /**
   * Id the sender's client generated for this message. A client that never
   * got an ack (dropped connection) resends with the same id, and the unique
   * index below turns that into a no-op instead of a duplicate message.
   */
  clientId: string;
  createdAt: Date;
}

const chatMessageSchema = new Schema<ChatMessageDocument>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: "Workspace", required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    userName: { type: String, required: true },
    text: { type: String, required: true },
    clientId: { type: String, required: true }
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// Newest-first history pages for a workspace, and deleteMany by workspace.
chatMessageSchema.index({ workspaceId: 1, createdAt: -1, _id: -1 });
// Idempotent sends (see clientId).
chatMessageSchema.index({ workspaceId: 1, userId: 1, clientId: 1 }, { unique: true });

export const ChatMessage = mongoose.model<ChatMessageDocument>("ChatMessage", chatMessageSchema);
