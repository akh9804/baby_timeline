import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, rename, rm, stat } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createImageThumbnail, ImageProcessingError } from '../image-processing.js';
import { createVideoThumbnail } from '../video-processing.js';
import videoUploadRoutes, { maxMediaFileSize } from './video-upload.js';

const mimeTypePattern = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;
const previewableMediaTypes = new Set([
  'image/avif',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
  'video/quicktime',
  'video/webm',
]);
const imageMediaTypes = new Set(['image/avif', 'image/gif', 'image/jpeg', 'image/png', 'image/webp']);
const videoMediaTypes = new Set(['video/mp4', 'video/quicktime', 'video/webm']);

interface UploadedMedia {
  id: number;
  filename: string;
  contentType: string | null;
  sizeBytes: number | null;
  storageKey: string | null;
  thumbnailContentType: string | null;
}

interface UploadQuery {
  momentId?: string;
}

interface ByteRange {
  start: number;
  end: number;
}

export interface MediaToSave {
  sourcePath: string;
  storageKey: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  momentId: number | null;
}

export type SavedMedia = Awaited<ReturnType<typeof saveMedia>>;

const videoThumbnailJobs = new Map<string, Promise<void>>();

async function ensureVideoThumbnail(sourcePath: string, thumbnailPath: string) {
  const currentJob = videoThumbnailJobs.get(thumbnailPath);
  if (currentJob) return currentJob;

  const job = createVideoThumbnail(sourcePath, thumbnailPath);
  videoThumbnailJobs.set(thumbnailPath, job);

  try {
    await job;
  } finally {
    videoThumbnailJobs.delete(thumbnailPath);
  }
}

async function saveMedia(
  fastify: FastifyInstance,
  { sourcePath, storageKey, filename, contentType, sizeBytes, momentId }: MediaToSave,
) {
  const filePath = fastify.mediaStorage.resolvePath(storageKey);
  const thumbnailPath = fastify.mediaStorage.resolvePath(`thumbnails/${storageKey}.webp`);
  const videoThumbnailPath = fastify.mediaStorage.resolvePath(`thumbnails/${storageKey}.jpg`);
  let thumbnailContentType: string | null = null;
  let moved = false;

  try {
    if (momentId !== null && !fastify.db.prepare('SELECT id FROM moments WHERE id = ?').get(momentId)) {
      throw Object.assign(new Error('Moment not found'), { statusCode: 404 });
    }

    if (imageMediaTypes.has(contentType)) {
      await createImageThumbnail(sourcePath, thumbnailPath);
      thumbnailContentType = 'image/webp';
    } else if (videoMediaTypes.has(contentType)) {
      try {
        await createVideoThumbnail(sourcePath, videoThumbnailPath);
        thumbnailContentType = 'image/jpeg';
      } catch (error) {
        fastify.log.warn({ err: error, filename }, 'Video thumbnail generation failed');
      }
    }

    if (sourcePath !== filePath) {
      await rename(sourcePath, filePath);
      moved = true;
    }
    const result = fastify.db
      .prepare(
        `INSERT INTO media_items (filename, storage_key, content_type, thumbnail_content_type, size_bytes, moment_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(filename, storageKey, contentType, thumbnailContentType, sizeBytes, momentId);

    return { id: Number(result.lastInsertRowid), filename, contentType, thumbnailContentType, sizeBytes };
  } catch (error) {
    if (moved) await rename(filePath, sourcePath);
    await Promise.all([rm(thumbnailPath, { force: true }), rm(videoThumbnailPath, { force: true })]);
    throw error;
  }
}

function parseByteRange(value: string | undefined, size: number): ByteRange | null | 'invalid' {
  if (value === undefined) return null;

  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || size === 0 || (match[1] === '' && match[2] === '')) return 'invalid';

  if (match[1] === '') {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return 'invalid';
    return { start: Math.max(size - suffixLength, 0), end: size - 1 };
  }

  const start = Number(match[1]);
  const requestedEnd = match[2] === '' ? size - 1 : Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start >= size || requestedEnd < start) {
    return 'invalid';
  }

  return { start, end: Math.min(requestedEnd, size - 1) };
}

const mediaUploadRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.register(multipart, {
    limits: {
      files: 1,
      fields: 0,
      parts: 1,
      fileSize: maxMediaFileSize,
    },
  });

  fastify.post<{ Querystring: UploadQuery }>(
    '/media/upload',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            momentId: { type: 'string', pattern: '^[1-9][0-9]*$' },
          },
        },
      },
      preHandler: async (request, reply) => {
        if (request.auth?.role !== 'admin') {
          return reply.code(403).send({ message: 'Administrator access required' });
        }
      },
    },
    async (request, reply) => {
      const file = await request.file();

      if (!file) {
        return reply.code(400).send({ message: 'A file is required' });
      }

      if (!file.filename || file.filename.length > 255) {
        file.file.resume();
        return reply.code(400).send({ message: 'Filename must be between 1 and 255 characters' });
      }

      const storageKey = randomUUID();
      const filePath = fastify.mediaStorage.resolvePath(storageKey);
      let sizeBytes = 0;

      await mkdir(fastify.mediaStorage.rootPath, { recursive: true });

      try {
        const countBytes = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            sizeBytes += chunk.length;
            callback(null, chunk);
          },
        });

        await pipeline(file.file, countBytes, createWriteStream(filePath, { flags: 'wx' }));

        if (file.file.truncated) {
          const error = new Error(`Uploaded file exceeds the ${maxMediaFileSize} byte limit`);
          Object.assign(error, { statusCode: 413 });
          throw error;
        }

        const contentType = mimeTypePattern.test(file.mimetype) ? file.mimetype : 'application/octet-stream';
        const momentId = request.query.momentId ? Number(request.query.momentId) : null;
        const media = await saveMedia(fastify, {
          sourcePath: filePath,
          storageKey,
          filename: file.filename,
          contentType,
          sizeBytes,
          momentId,
        });
        return reply.code(201).send(media);
      } catch (error) {
        await rm(filePath, { force: true });

        if (error instanceof ImageProcessingError) {
          return reply.code(422).send({ message: 'The uploaded file is not a valid supported image' });
        }

        throw error;
      }
    },
  );

  fastify.register(videoUploadRoutes, { saveMedia });

  fastify.delete<{ Params: { id: string } }>(
    '/media/:id',
    {
      preHandler: async (request, reply) => {
        if (request.auth?.role !== 'admin') {
          return reply.code(403).send({ message: 'Administrator access required' });
        }
      },
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: '^[1-9][0-9]*$' } },
        },
      },
    },
    async (request, reply) => {
      const mediaItem = fastify.db
        .prepare('SELECT storage_key AS storageKey FROM media_items WHERE id = ?')
        .get(Number(request.params.id)) as { storageKey: string | null } | undefined;

      if (!mediaItem) return reply.code(404).send({ message: 'Media file not found' });

      fastify.db.prepare('DELETE FROM media_items WHERE id = ?').run(Number(request.params.id));
      if (mediaItem.storageKey) {
        await Promise.all([
          rm(fastify.mediaStorage.resolvePath(mediaItem.storageKey), { force: true }),
          rm(fastify.mediaStorage.resolvePath(`thumbnails/${mediaItem.storageKey}.webp`), { force: true }),
          rm(fastify.mediaStorage.resolvePath(`thumbnails/${mediaItem.storageKey}.jpg`), { force: true }),
        ]);
      }

      return reply.code(204).send();
    },
  );

  fastify.get<{ Params: { id: string } }>(
    '/media/:id/file',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', pattern: '^[1-9][0-9]*$' },
          },
        },
      },
    },
    async (request, reply) => {
      const mediaItem = fastify.db
        .prepare(
          `
            SELECT id, filename, content_type AS contentType,
              size_bytes AS sizeBytes, storage_key AS storageKey
            FROM media_items
            WHERE id = ?
          `,
        )
        .get(Number(request.params.id)) as UploadedMedia | undefined;

      if (!mediaItem?.storageKey || !mediaItem.contentType || mediaItem.sizeBytes === null) {
        return reply.code(404).send({ message: 'Media file not found' });
      }

      const filePath = fastify.mediaStorage.resolvePath(mediaItem.storageKey);
      let fileSize: number;
      try {
        fileSize = (await stat(filePath)).size;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return reply.code(404).send({ message: 'Media file not found' });
        }
        throw error;
      }

      const safeFilename = encodeURIComponent(mediaItem.filename).replace(/[!'()*]/g, (character) => {
        return `%${character.charCodeAt(0).toString(16).toUpperCase()}`;
      });
      const disposition = previewableMediaTypes.has(mediaItem.contentType) ? 'inline' : 'attachment';
      const range = parseByteRange(request.headers.range, fileSize);

      if (range === 'invalid') {
        return reply
          .code(416)
          .header('content-range', `bytes */${fileSize}`)
          .send({ message: 'Requested range is not satisfiable' });
      }

      if (range) {
        const contentLength = range.end - range.start + 1;
        return reply
          .code(206)
          .header('accept-ranges', 'bytes')
          .header('content-type', mediaItem.contentType)
          .header('content-length', contentLength)
          .header('content-range', `bytes ${range.start}-${range.end}/${fileSize}`)
          .header('content-disposition', `${disposition}; filename*=UTF-8''${safeFilename}`)
          .header('x-content-type-options', 'nosniff')
          .send(createReadStream(filePath, { start: range.start, end: range.end }));
      }

      return reply
        .header('accept-ranges', 'bytes')
        .header('content-type', mediaItem.contentType)
        .header('content-length', fileSize)
        .header('content-disposition', `${disposition}; filename*=UTF-8''${safeFilename}`)
        .header('x-content-type-options', 'nosniff')
        .send(createReadStream(filePath));
    },
  );

  fastify.get<{ Params: { id: string } }>(
    '/media/:id/thumbnail',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', pattern: '^[1-9][0-9]*$' },
          },
        },
      },
    },
    async (request, reply) => {
      const mediaItem = fastify.db
        .prepare(
          `
            SELECT content_type AS contentType, storage_key AS storageKey,
              thumbnail_content_type AS thumbnailContentType
            FROM media_items
            WHERE id = ?
          `,
        )
        .get(Number(request.params.id)) as
        Pick<UploadedMedia, 'contentType' | 'storageKey' | 'thumbnailContentType'> | undefined;

      if (!mediaItem?.storageKey || !mediaItem.contentType) {
        return reply.code(404).send({ message: 'Media thumbnail not found' });
      }

      const isImage = imageMediaTypes.has(mediaItem.contentType);
      const isVideo = videoMediaTypes.has(mediaItem.contentType);

      if (!isImage && !isVideo) {
        return reply.code(404).send({ message: 'Media thumbnail not found' });
      }

      if (isVideo) {
        const thumbnailPath = fastify.mediaStorage.resolvePath(`thumbnails/${mediaItem.storageKey}.jpg`);

        try {
          await access(thumbnailPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;

          try {
            await ensureVideoThumbnail(fastify.mediaStorage.resolvePath(mediaItem.storageKey), thumbnailPath);
            fastify.db
              .prepare("UPDATE media_items SET thumbnail_content_type = 'image/jpeg' WHERE id = ?")
              .run(Number(request.params.id));
          } catch (thumbnailError) {
            fastify.log.warn(
              { err: thumbnailError, mediaId: Number(request.params.id) },
              'Video thumbnail generation failed',
            );
            return reply.code(404).send({ message: 'Video poster not found' });
          }
        }

        fastify.db
          .prepare(
            "UPDATE media_items SET thumbnail_content_type = 'image/jpeg' WHERE id = ? AND thumbnail_content_type IS NULL",
          )
          .run(Number(request.params.id));

        return reply
          .header('content-type', 'image/jpeg')
          .header('content-disposition', 'inline')
          .header('x-content-type-options', 'nosniff')
          .send(createReadStream(thumbnailPath));
      }

      let thumbnailPath = fastify.mediaStorage.resolvePath(`thumbnails/${mediaItem.storageKey}.webp`);
      let contentType = mediaItem.thumbnailContentType ?? 'image/webp';

      try {
        await access(thumbnailPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }

        if (!isImage) {
          return reply.code(404).send({ message: 'Video poster not found' });
        }

        // Older image uploads have no thumbnail yet, so serve the original until reprocessed.
        thumbnailPath = fastify.mediaStorage.resolvePath(mediaItem.storageKey);
        contentType = mediaItem.contentType;
      }

      return reply
        .header('content-type', contentType)
        .header('content-disposition', 'inline')
        .header('x-content-type-options', 'nosniff')
        .send(createReadStream(thumbnailPath));
    },
  );
};

export default mediaUploadRoutes;
