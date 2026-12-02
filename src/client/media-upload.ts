interface VideoProgress {
  offset: number;
  chunkSize: number;
}

const videoTypesByExtension: Record<string, string> = {
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  m4v: 'video/x-m4v',
};

const videoUploadsUrl = '/media/video-uploads';

export function videoContentType(file: File) {
  if (file.type.startsWith('video/')) return file.type;
  if (file.type && file.type !== 'application/octet-stream') return undefined;
  const extension = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase() ?? '';
  if (Object.hasOwn(videoTypesByExtension, extension)) return videoTypesByExtension[extension];
}

class UploadRequestError extends Error {
  constructor(readonly status: number) {
    super(`Upload request failed (${status})`);
  }
}

function sendWithProgress(
  method: 'POST' | 'PATCH',
  url: string,
  body: FormData | Blob,
  onProgress: (ratio: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open(method, url);
    if (body instanceof Blob) request.setRequestHeader('content-type', 'application/octet-stream');
    request.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    });
    request.addEventListener('load', () => {
      if (request.status >= 200 && request.status < 300) resolve(request.responseText);
      else reject(new UploadRequestError(request.status));
    });
    request.addEventListener('error', () => reject(new UploadRequestError(0)));
    request.send(body);
  });
}

async function retryUploadRequest<T>(send: () => Promise<T>): Promise<T> {
  for (const delay of [650, 1300]) {
    try {
      return await send();
    } catch (error) {
      if (
        !(error instanceof UploadRequestError) ||
        (error.status !== 0 && error.status !== 408 && error.status < 500)
      ) {
        throw error;
      }
      await new Promise((resolve) => window.setTimeout(resolve, delay));
    }
  }
  return send();
}

async function completeVideoUpload(url: string) {
  let response: Response;
  try {
    response = await fetch(`${url}/complete`, { method: 'POST' });
  } catch {
    throw new UploadRequestError(0);
  }
  if (!response.ok) throw new UploadRequestError(response.status);
}

async function uploadVideo(
  file: File,
  contentType: string,
  momentId: number,
  onProgress: (progress: number) => void,
  previousUploadId: string | undefined,
  rememberUpload: (id: string) => void,
) {
  let url = previousUploadId ? `${videoUploadsUrl}/${previousUploadId}` : '';
  let progress: VideoProgress | undefined;
  if (url) {
    const response = await fetch(url, { cache: 'no-store' });
    if (response.ok) progress = (await response.json()) as VideoProgress;
    else if (response.status !== 404) throw new UploadRequestError(response.status);
  }
  if (!progress) {
    const response = await fetch(videoUploadsUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filename: file.name, contentType, sizeBytes: file.size, momentId }),
    });
    if (!response.ok) throw new UploadRequestError(response.status);
    const session = (await response.json()) as VideoProgress & { id: string };
    url = `${videoUploadsUrl}/${session.id}`;
    rememberUpload(session.id);
    progress = session;
  }

  const reportBytes = (bytes: number) => onProgress(Math.min(99, Math.floor((bytes / file.size) * 100)));
  reportBytes(progress.offset);
  while (progress.offset < file.size) {
    const { offset, chunkSize } = progress;
    const chunk = file.slice(offset, offset + chunkSize);
    const body = await retryUploadRequest(() =>
      sendWithProgress('PATCH', `${url}?offset=${offset}`, chunk, (ratio) => {
        reportBytes(offset + ratio * chunk.size);
      }),
    );
    progress = JSON.parse(body) as VideoProgress;
    reportBytes(progress.offset);
  }
  await retryUploadRequest(() => completeVideoUpload(url));
}

export async function uploadFile(
  file: File,
  momentId: number,
  onProgress: (progress: number) => void,
  previousUploadId: string | undefined,
  rememberUpload: (id: string) => void,
) {
  try {
    const contentType = videoContentType(file);
    if (contentType) {
      await uploadVideo(file, contentType, momentId, onProgress, previousUploadId, rememberUpload);
    } else {
      const formData = new FormData();
      formData.set('file', file);
      await sendWithProgress('POST', `/media/upload?momentId=${momentId}`, formData, (ratio) => {
        onProgress(Math.round(ratio * 100));
      });
    }
  } catch (error) {
    if (error instanceof UploadRequestError && error.status === 413) {
      throw new Error(`${file.name} 파일이 업로드 용량 제한을 초과했어요.`, { cause: error });
    }
    throw new Error(`${file.name} 파일을 업로드하지 못했어요. 다시 시도해 주세요.`, { cause: error });
  }
}
