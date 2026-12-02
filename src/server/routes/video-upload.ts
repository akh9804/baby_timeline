import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import type { MediaToSave, SavedMedia } from './media-upload.js';

const chunkSize = 5 * 1024 * 1024;
export const maxMediaFileSize = 1024 * 1024 * 1024;
const uploadLifetimeMs = 24 * 60 * 60 * 1000;
const partialDirectory = '.pending-video-uploads';

interface VideoMetadata {
  filename: string;
  contentType: string;
  sizeBytes: number;
  momentId: number;
}

interface VideoUpload extends VideoMetadata {
  owner: string;
  offset: number;
  updatedAt: number;
  busy: boolean;
  media?: SavedMedia;
}

interface UploadParams {
  uploadId: string;
}

interface VideoUploadOptions {
  saveMedia(fastify: FastifyInstance, details: MediaToSave): Promise<SavedMedia>;
}

const videoUploadRoutes: FastifyPluginAsync<VideoUploadOptions> = async (fastify, { saveMedia }) => {
  const uploads = new Map<string, VideoUpload>();
  const directory = fastify.mediaStorage.resolvePath(partialDirectory);
  const partialPath = (id: string) => fastify.mediaStorage.resolvePath(`${partialDirectory}/${id}`);
  const progress = (upload: VideoUpload) => ({ offset: upload.offset, chunkSize });

  async function cleanExpiredUploads() {
    const cutoff = Date.now() - uploadLifetimeMs;
    for (const [id, upload] of uploads) {
      if (!upload.busy && upload.updatedAt < cutoff) uploads.delete(id);
    }

    try {
      for (const file of await readdir(directory, { withFileTypes: true })) {
        if (!file.isFile() || !/^[0-9a-f-]{36}$/.test(file.name) || uploads.has(file.name)) continue;
        const path = partialPath(file.name);
        if ((await stat(path)).mtimeMs < cutoff) await rm(path, { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        fastify.log.warn({ err: error }, 'Could not clean expired video uploads');
      }
    }
  }

  const cleanup = setInterval(() => void cleanExpiredUploads(), 60 * 60 * 1000).unref();
  fastify.addHook('onClose', async () => clearInterval(cleanup));

  // This parser is scoped to the video upload plugin. The route bounds each Buffer to one chunk.
  fastify.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => {
    done(null, body);
  });

  fastify.addHook('preHandler', async (request, reply) => {
    if (request.auth?.role !== 'admin') {
      return reply.code(403).send({ message: 'Administrator access required' });
    }
  });

  function ownedUpload(id: string, owner: string | undefined) {
    const upload = uploads.get(id);
    return upload?.owner === owner ? upload : undefined;
  }

  fastify.post<{ Body: VideoMetadata }>(
    '/media/video-uploads',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['filename', 'contentType', 'sizeBytes', 'momentId'],
          properties: {
            filename: { type: 'string', minLength: 1, maxLength: 255 },
            contentType: { type: 'string', pattern: '^video/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$' },
            sizeBytes: { type: 'integer', minimum: 1, maximum: maxMediaFileSize },
            momentId: { type: 'integer', minimum: 1 },
          },
        },
      },
    },
    async (request, reply) => {
      const { filename, contentType, sizeBytes, momentId } = request.body;
      if (!fastify.db.prepare('SELECT id FROM moments WHERE id = ?').get(momentId)) {
        return reply.code(404).send({ message: 'Moment not found' });
      }

      const id = randomUUID();
      await mkdir(directory, { recursive: true });
      await writeFile(partialPath(id), '', { flag: 'wx' });
      const upload: VideoUpload = {
        filename,
        contentType: contentType.toLowerCase(),
        sizeBytes,
        momentId,
        owner: request.auth!.accountId,
        offset: 0,
        updatedAt: Date.now(),
        busy: false,
      };
      uploads.set(id, upload);
      return reply.code(201).send({ id, ...progress(upload) });
    },
  );

  fastify.get<{ Params: UploadParams }>('/media/video-uploads/:uploadId', async (request, reply) => {
    const upload = ownedUpload(request.params.uploadId, request.auth?.accountId);
    if (!upload) return reply.code(404).send({ message: 'Video upload not found' });
    return reply.header('cache-control', 'no-store').send(progress(upload));
  });

  fastify.patch<{ Params: UploadParams; Querystring: { offset: number }; Body: Buffer }>(
    '/media/video-uploads/:uploadId',
    {
      bodyLimit: chunkSize,
      schema: {
        querystring: {
          type: 'object',
          required: ['offset'],
          properties: { offset: { type: 'integer', minimum: 0, maximum: maxMediaFileSize } },
        },
      },
    },
    async (request, reply) => {
      const id = request.params.uploadId;
      const upload = ownedUpload(id, request.auth?.accountId);
      if (!upload) return reply.code(404).send({ message: 'Video upload not found' });
      if (!Buffer.isBuffer(request.body)) return reply.code(415).send({ message: 'A binary chunk is required' });

      const { offset } = request.query;
      const length = Math.min(chunkSize, upload.sizeBytes - offset);
      if (offset % chunkSize !== 0 || length <= 0 || request.body.length !== length) {
        return reply.code(400).send({ message: 'Invalid video chunk offset or length' });
      }
      // A successful write may have reached disk even if its HTTP response was lost.
      if (offset + length <= upload.offset) return progress(upload);
      if (offset !== upload.offset) return reply.code(409).send(progress(upload));
      if (upload.busy) return reply.code(503).send({ message: 'Video upload is busy' });

      upload.busy = true;
      try {
        await pipeline([request.body], createWriteStream(partialPath(id), { flags: 'r+', start: offset }));
        upload.offset += length;
        upload.updatedAt = Date.now();
        return progress(upload);
      } finally {
        upload.busy = false;
      }
    },
  );

  fastify.post<{ Params: UploadParams }>('/media/video-uploads/:uploadId/complete', async (request, reply) => {
    const id = request.params.uploadId;
    const upload = ownedUpload(id, request.auth?.accountId);
    if (!upload) return reply.code(404).send({ message: 'Video upload not found' });
    if (upload.media) return reply.code(201).send(upload.media);
    if (upload.offset !== upload.sizeBytes) return reply.code(409).send(progress(upload));
    if (upload.busy) return reply.code(503).send({ message: 'Video upload is busy' });

    upload.busy = true;
    try {
      upload.media = await saveMedia(fastify, {
        sourcePath: partialPath(id),
        storageKey: id,
        filename: upload.filename,
        contentType: upload.contentType,
        sizeBytes: upload.sizeBytes,
        momentId: upload.momentId,
      });
      upload.updatedAt = Date.now();
      return reply.code(201).send(upload.media);
    } finally {
      upload.busy = false;
    }
  });
};

export default videoUploadRoutes;
