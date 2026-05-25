(function () {
  'use strict';

  const CHUNK_SIZE = 5 * 1024 * 1024;
  const CONCURRENT_CHUNKS = 3;
  const MAX_RETRY_TIMES = 3;
  const MAX_CONCURRENT_FILES = 3;

  const STATUS = {
    HASHING: 'hashing',
    PENDING: 'pending',
    UPLOADING: 'uploading',
    PAUSED: 'paused',
    SUCCESS: 'success',
    FAILED: 'failed',
    CANCELED: 'canceled',
  };

  const activeFiles = new Map();
  let workerUrl = null;

  function getWorkerUrl() {
    if (workerUrl) return workerUrl;
    const workerCode = `
      self.onmessage = async function(e) {
        const file = e.data.file;
        const hash = await computeHash(file);
        self.postMessage({ hash });
      };

      async function computeHash(file) {
        const chunkSize = 2 * 1024 * 1024;
        const totalChunks = Math.ceil(file.size / chunkSize);
        const hashBuffer = new Uint8Array(0);

        if (window.crypto && window.crypto.subtle) {
          const chunks = [];
          for (let i = 0; i < totalChunks; i++) {
            const start = i * chunkSize;
            const end = Math.min(start + chunkSize, file.size);
            const chunk = file.slice(start, end);
            chunks.push(await chunk.arrayBuffer());
          }
          const combined = new Uint8Array(file.size);
          let offset = 0;
          for (const buf of chunks) {
            combined.set(new Uint8Array(buf), offset);
            offset += buf.byteLength;
          }
          return await simpleHash(combined);
        } else {
          return await simpleHashFile(file);
        }
      }

      async function simpleHashFile(file) {
        const chunkSize = 2 * 1024 * 1024;
        const totalChunks = Math.ceil(file.size / chunkSize);
        let h = 0;
        for (let i = 0; i < totalChunks; i++) {
          const start = i * chunkSize;
          const end = Math.min(start + chunkSize, file.size);
          const chunk = file.slice(start, end);
          const buf = await chunk.arrayBuffer();
          const view = new DataView(buf);
          for (let j = 0; j < buf.byteLength; j += 4) {
            h = ((h << 5) - h + (view.getUint32(j, true) | 0)) | 0;
          }
        }
        return Math.abs(h).toString(36) + '_' + file.size;
      }

      function simpleHash(bytes) {
        let h = 0;
        for (let i = 0; i < bytes.length; i++) {
          h = ((h << 5) - h + bytes[i]) | 0;
        }
        return Math.abs(h).toString(36) + '_' + bytes.length;
      }
    `;
    const blob = new Blob([workerCode], { type: 'application/javascript' });
    workerUrl = URL.createObjectURL(blob);
    return workerUrl;
  }

  function computeFileHash(file) {
    return new Promise((resolve, reject) => {
      try {
        const worker = new Worker(getWorkerUrl());
        worker.onmessage = function (e) {
          resolve(e.data.hash);
          worker.terminate();
        };
        worker.onerror = function (err) {
          reject(err);
          worker.terminate();
        };
        worker.postMessage({ file });
      } catch {
        reject(new Error('Worker 创建失败'));
      }
    });
  }

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  class FileUploader {
    constructor(file, callbacks) {
      this.file = file;
      this.callbacks = callbacks;
      this.fileHash = null;
      this.totalChunks = Math.ceil(file.size / CHUNK_SIZE);
      this.chunkSize = CHUNK_SIZE;
      this.uploadedChunks = new Set();
      this.failedChunks = new Map();
      this.status = STATUS.HASHING;
      this.progress = 0;
      this.uploadedSize = 0;
      this.paused = false;
      this.canceled = false;
      this.abortControllers = new Map();
      this.uploadId = 'u_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    }

    async start() {
      try {
        this.callbacks.onStatusChange?.(this.status);
        this.fileHash = await computeFileHash(this.file);

        const activeCount = Array.from(activeFiles.values()).filter(
          (u) => u.status === STATUS.UPLOADING
        ).length;
        if (activeCount >= MAX_CONCURRENT_FILES) {
          this.status = STATUS.PENDING;
          this.callbacks.onStatusChange?.(this.status);
          this.callbacks.onPendingQueue?.();
          return;
        }

        this.status = STATUS.UPLOADING;
        this.callbacks.onStatusChange?.(this.status);

        const statusRes = await this.checkStatus();

        if (statusRes.status === 'uploaded') {
          this.uploadedChunks = new Set(
            Array.from({ length: this.totalChunks }, (_, i) => i)
          );
          this.progress = 100;
          this.uploadedSize = this.file.size;
          this.status = STATUS.SUCCESS;
          this.callbacks.onProgress?.(this.progress, this.uploadedSize);
          this.callbacks.onStatusChange?.(this.status);
          this.callbacks.onSuccess?.();
          return;
        }

        if (statusRes.uploadedChunks && statusRes.uploadedChunks.length > 0) {
          this.uploadedChunks = new Set(statusRes.uploadedChunks);
          this.uploadedSize = this.uploadedChunks.size * CHUNK_SIZE;
          if (this.uploadedSize > this.file.size) this.uploadedSize = this.file.size;
          this.progress = Math.round((this.uploadedSize / this.file.size) * 100);
          this.callbacks.onProgress?.(this.progress, this.uploadedSize);
        }

        await this.uploadMissingChunks();
      } catch (err) {
        if (err.name !== 'AbortError') {
          this.status = STATUS.FAILED;
          this.callbacks.onStatusChange?.(this.status);
          this.callbacks.onError?.(err.message || '上传失败');
        }
      }
    }

    async checkStatus() {
      const res = await fetch(
        `/api/upload/status?fileHash=${this.fileHash}&totalChunks=${this.totalChunks}&fileName=${encodeURIComponent(this.file.name)}`
      );
      const data = await res.json();
      if (data.code !== 0) throw new Error(data.message || '查询状态失败');
      return data.data;
    }

    async uploadMissingChunks() {
      const missing = [];
      for (let i = 0; i < this.totalChunks; i++) {
        if (!this.uploadedChunks.has(i)) {
          missing.push(i);
        }
      }

      if (missing.length === 0) {
        await this.mergeChunks();
        return;
      }

      let cursor = 0;

      const uploadNext = async () => {
        while (cursor < missing.length) {
          if (this.paused) return;
          if (this.canceled) return;

          const idx = missing[cursor++];
          await this.uploadChunk(idx);
        }
      };

      const workers = [];
      for (let w = 0; w < Math.min(CONCURRENT_CHUNKS, missing.length); w++) {
        workers.push(uploadNext());
      }
      await Promise.all(workers);

      if (this.paused) return;
      if (this.canceled) return;

      if (this.uploadedChunks.size === this.totalChunks) {
        await this.mergeChunks();
      }
    }

    async uploadChunk(chunkIndex, retry = 0) {
      const start = chunkIndex * this.chunkSize;
      const end = Math.min(start + this.chunkSize, this.file.size);
      const chunkBlob = this.file.slice(start, end);

      const formData = new FormData();
      formData.append('fileHash', this.fileHash);
      formData.append('chunkIndex', chunkIndex);
      formData.append('totalChunks', this.totalChunks);
      formData.append('chunk', chunkBlob);

      const controller = new AbortController();
      this.abortControllers.set(chunkIndex, controller);

      try {
        const res = await fetch('/api/upload/chunk', {
          method: 'POST',
          body: formData,
          signal: controller.signal,
        });

        this.abortControllers.delete(chunkIndex);

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.message || `分片 ${chunkIndex} 上传失败`);
        }

        const data = await res.json();
        if (data.code !== 0) {
          throw new Error(data.message || `分片 ${chunkIndex} 上传失败`);
        }

        if (!data.data.skipped) {
          this.uploadedChunks.add(chunkIndex);
          this.uploadedSize += end - start;
          if (this.uploadedSize > this.file.size) this.uploadedSize = this.file.size;
          this.progress = Math.round((this.uploadedSize / this.file.size) * 100);
          this.callbacks.onProgress?.(this.progress, this.uploadedSize);
        }
      } catch (err) {
        this.abortControllers.delete(chunkIndex);

        if (err.name === 'AbortError') {
          if (!this.canceled && !this.paused) {
            if (retry < MAX_RETRY_TIMES) {
              return this.uploadChunk(chunkIndex, retry + 1);
            }
            this.failedChunks.set(chunkIndex, err.message);
          }
          throw err;
        }

        if (retry < MAX_RETRY_TIMES) {
          return this.uploadChunk(chunkIndex, retry + 1);
        }

        this.failedChunks.set(chunkIndex, err.message);
        throw new Error(`分片 ${chunkIndex} 上传失败：${err.message}`);
      }
    }

    async mergeChunks() {
      const res = await fetch('/api/upload/merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileHash: this.fileHash,
          totalChunks: this.totalChunks,
          fileName: this.file.name,
          fileSize: this.file.size,
        }),
      });

      const data = await res.json();

      if (data.code !== 0) {
        this.status = STATUS.FAILED;
        this.callbacks.onStatusChange?.(this.status);
        this.callbacks.onError?.(data.message || '合并失败');
        return;
      }

      this.progress = 100;
      this.uploadedSize = this.file.size;
      this.status = STATUS.SUCCESS;
      this.callbacks.onProgress?.(this.progress, this.uploadedSize);
      this.callbacks.onStatusChange?.(this.status);
      this.callbacks.onSuccess?.();
    }

    pause() {
      if (this.status !== STATUS.UPLOADING) return;
      this.paused = true;
      this.abortControllers.forEach((ctrl) => ctrl.abort());
      this.abortControllers.clear();
      this.status = STATUS.PAUSED;
      this.callbacks.onStatusChange?.(this.status);
    }

    async resume() {
      if (this.status !== STATUS.PAUSED) return;
      this.paused = false;
      this.status = STATUS.UPLOADING;
      this.callbacks.onStatusChange?.(this.status);

      const statusRes = await this.checkStatus();
      if (statusRes.uploadedChunks) {
        this.uploadedChunks = new Set([
          ...this.uploadedChunks,
          ...statusRes.uploadedChunks,
        ]);
      }

      await this.uploadMissingChunks();
    }

    async cancel() {
      this.canceled = true;
      this.paused = true;
      this.abortControllers.forEach((ctrl) => ctrl.abort());
      this.abortControllers.clear();

      try {
        if (this.fileHash) {
          await fetch('/api/upload/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileHash: this.fileHash }),
          });
        }
      } catch (_) {}

      this.status = STATUS.CANCELED;
      this.callbacks.onStatusChange?.(this.status);
    }
  }

  window.FileUploader = FileUploader;
  window.UPLOAD_CONSTANTS = {
    CHUNK_SIZE,
    CONCURRENT_CHUNKS,
    MAX_RETRY_TIMES,
    MAX_CONCURRENT_FILES,
    STATUS,
  };
  window.formatSize = formatSize;
})();
