import Type from 'typebox';
import { Nullable } from '../api/schemas.js';

export const Visibility = Type.Union([Type.Literal('everyone'), Type.Literal('office')], {
  description: "'office' notes are never shown to technicians or contractors",
});

export const Comment = Type.Object({
  id: Type.String(),
  jobId: Type.String(),
  author: Type.Object({ clientId: Type.String(), name: Type.String(), role: Type.String() }, { description: 'As the author was when posting' }),
  body: Nullable(Type.String({ description: 'Null once the note is deleted' })),
  visibility: Visibility,
  attachmentIds: Type.Array(Type.String()),
  clientCommentId: Nullable(Type.String()),
  createdAt: Type.String({ format: 'date-time' }),
  editedAt: Nullable(Type.String({ format: 'date-time' })),
  deletedAt: Nullable(Type.String({ format: 'date-time' })),
  editableUntil: Type.String({ format: 'date-time', description: 'The author may edit the note until then' }),
});

export const AddCommentBody = Type.Object({
  body: Type.String({ minLength: 1, maxLength: 5000 }),
  visibility: Type.Optional(Visibility),
  clientCommentId: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: 'Device-generated id; posting it again returns the first note' })),
  attachmentIds: Type.Optional(Type.Array(Type.String(), { maxItems: 20, description: 'Attachments already uploaded to this job' })),
}, { additionalProperties: false });

export const EditCommentBody = Type.Object({ body: Type.String({ minLength: 1, maxLength: 5000 }) }, { additionalProperties: false });

export const ListCommentsQuery = Type.Object({
  after: Type.Optional(Type.String({ description: 'Return notes after this note id' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, default: 200 })),
});
