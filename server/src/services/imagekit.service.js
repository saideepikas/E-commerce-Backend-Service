import { env } from '../config/env.js';
import { AppError } from '../utils/app-error.js';
import { fileTypeFromBuffer } from 'file-type';

export class ImageKitService {
  constructor({ config = env, fetchImpl = fetch } = {}) {
    this.config = config;
    this.fetch = fetchImpl;
  }

  async detectImageType(buffer) {
    const type = await fileTypeFromBuffer(buffer);
    return type && ['image/jpeg', 'image/png'].includes(type.mime) ? type : null;
  }

  #authorization() {
    if (!this.config.imageKitPrivateKey || !this.config.imageKitUrlEndpoint) {
      throw new AppError(503, 'IMAGEKIT_NOT_CONFIGURED', 'Image storage is not configured.');
    }
    return `Basic ${Buffer.from(`${this.config.imageKitPrivateKey}:`).toString('base64')}`;
  }

  async upload({ buffer, fileName, mimeType, folder }) {
    const body = new FormData();
    body.append('file', new Blob([buffer], { type: mimeType }), fileName);
    body.append('fileName', fileName);
    body.append('folder', folder);
    body.append('useUniqueFileName', 'true');

    let response;
    try {
      response = await this.fetch('https://upload.imagekit.io/api/v1/files/upload', {
        method: 'POST',
        headers: { authorization: this.#authorization() },
        body,
      });
      const payload = await response.json();
      if (!response.ok || !payload.fileId || !payload.url)
        throw new Error('ImageKit upload rejected');
      return { fileId: payload.fileId, url: payload.url };
    } catch {
      throw new AppError(502, 'IMAGEKIT_UPLOAD_FAILED', 'The image could not be uploaded.');
    }
  }

  async delete(fileId) {
    let response;
    try {
      response = await this.fetch(
        `https://api.imagekit.io/v1/files/${encodeURIComponent(fileId)}`,
        { method: 'DELETE', headers: { authorization: this.#authorization() } },
      );
    } catch {
      throw new AppError(
        502,
        'IMAGEKIT_DELETE_FAILED',
        'The image could not be deleted from ImageKit.',
      );
    }
    if (!response.ok && response.status !== 404) {
      throw new AppError(
        502,
        'IMAGEKIT_DELETE_FAILED',
        'The image could not be deleted from ImageKit.',
      );
    }
  }
}
