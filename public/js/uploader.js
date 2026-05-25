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

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  let workerUrl = null;
  function getWorkerUrl() {
    if (workerUrl) return workerUrl;
    const workerCode = `
      self.onmessage = async function(e) {
        const file = e.data.file;
        const chunkSize = 2 * 1024 * 1024;
        const totalChunks = Math.ceil(file.size / chunkSize);
        let loaded = 0;

        if (file.size < 512 * 1024 * 1024) {
          const reader = new FileReader();
          reader.onload = async (ev) => {
            try {
              const buf = ev.target.result;
              const hashBuf = await crypto.subtle.digest('SHA-256', buf);
              const hashArray = Array.from(new Uint8Array(hashBuf));
              const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
              self.postMessage({ type: 'done', hash: hashHex });
            } catch (err) {
              self.postMessage({ type: 'error', message: err.message });
            }
          };
          reader.onerror = () => {
            self.postMessage({ type: 'error', message: '文件读取失败' });
          };
          reader.readAsArrayBuffer(file);
          return;
        }

        self.postMessage({ type: 'error', message: '文件超过 512MB，暂不支持' });
      };
    `;
    const blob = new Blob([workerCode], { type: 'application/javascript' });
    workerUrl = URL.createObjectURL(blob);
    return workerUrl;
  }

  function computeFileHash(file) {
    return new Promise((resolve, reject) => {
      try {
        const worker = new Worker(getWorkerUrl());
        let finished = false;

        const timeout = setTimeout(() => {
          if (!finished) {
            worker.terminate();
            reject(new Error('哈希计算超时'));
          }
        }, 300000);

        worker.onmessage = (e) => {
          if (e.data.type === 'done') {
            finished = true;
            clearTimeout(timeout);
            resolve(e.data.hash);
            worker.terminate();
          } else if (e.data.type === 'error') {
            finished = true;
            clearTimeout(timeout);
            reject(new Error(e.data.message));
            worker.terminate();
          }
        };

        worker.onerror = (err) => {
          finished = true;
          clearTimeout(timeout);
          reject(new Error('Worker 错误'));
          worker.terminate();
        };

        worker.postMessage({ file });
      } catch (err) {
        reject(err);
      }
    });
  }

  function uploadChunkXhr(fileHash, chunkIndex, totalChunks, chunkBlob, signal, onProgress) {
    return new Promise((resolve, reject) => {
      const formData = new FormData();
      formData.append('fileHash', fileHash);
      formData.append('chunkIndex', String(chunkIndex));
      formData.append('totalChunks', String(totalChunks));
      formData.append('chunk', chunkBlob);

      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/upload/chunk');

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) {
          onProgress(e.loaded, e.total);
        }
      };

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const data = JSON.parse(xhr.responseText);
            resolve(data);
          } catch (e) {
            reject(new Error('响应解析失败'));
          }
        } else {
          let msg = '分片上传失败';
          try {
            const err = JSON.parse(xhr.responseText);
            msg = err.message || msg;
          } catch (_) {}
          reject(new Error(msg));
        }
      };

      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.ontimeout = () => reject(new Error('请求超时'));
      xhr.onabort = () => {
        const err = new Error('上传被中断');
        err.name = 'AbortError';
        reject(err);
      };

      if (signal) {
        signal.addEventListener('abort', () => xhr.abort());
      }

      xhr.send(formData);
    });
  }

  function mergeChunksRequest(fileHash, totalChunks, fileName, fileSize) {
    return fetch('/api/upload/merge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileHash, totalChunks, fileName, fileSize }),
    }).then(r => r.json());
  }

  function cancelRequest(fileHash) {
    return fetch('/api/upload/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fileHash }),
    }).then(r => r.json()).catch(() => ({}));
  }

  function checkStatusRequest(fileHash, totalChunks, fileName) {
    return fetch(
      '/api/upload/status?fileHash=' + encodeURIComponent(fileHash) +
      '&totalChunks=' + encodeURIComponent(totalChunks) +
      '&fileName=' + encodeURIComponent(fileName)
    ).then(r => r.json());
  }

  class FileUploader {
    constructor(file, callbacks) {
      this.file = file;
      this.callbacks = callbacks;
      this.fileHash = null;
      this.totalChunks = Math.ceil(file.size / CHUNK_SIZE);
      this.chunkSize = CHUNK_SIZE;
      this.uploadedChunkIndexes = new Set();
      this.uploadingChunkProgress = new Map();
      this.failedChunks = new Map();
      this.status = STATUS.HASHING;
      this.progress = 0;
      this.hashProgress = 0;
      this.uploadedBytes = 0;
      this.paused = false;
      this.canceled = false;
      this.userPaused = false;
      this.abortControllers = new Map();
      this.uploadId = 'u_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
      this.uploadQueue = [];
      this.queueCursor = 0;
      this._destroyed = false;
      this._mergeInProgress = false;
    }

    _notify() {
      if (this._destroyed) return;
      this.callbacks.onUpdate?.();
    }

    _setStatus(s) {
      if (this._destroyed && s !== STATUS.CANCELED) return;
      this.status = s;
      this._notify();
    }

    _recalcProgress() {
      let uploaded = this.uploadedChunkIndexes.size * this.chunkSize;
      if (uploaded > this.file.size) uploaded = this.file.size;

      for (const [idx, info] of this.uploadingChunkProgress) {
        if (!this.uploadedChunkIndexes.has(idx)) {
          uploaded += info.loaded || 0;
        }
      }
      if (uploaded > this.file.size) uploaded = this.file.size;

      this.uploadedBytes = uploaded;
      this.progress = Math.min(100, Math.floor((uploaded / this.file.size) * 100));
    }

    _setUploadProgress(chunkIndex, loaded, total) {
      this.uploadingChunkProgress.set(chunkIndex, { loaded, total });
      this._recalcProgress();
      this._notify();
    }

    _markChunkUploaded(chunkIndex, skipped) {
      this.uploadingChunkProgress.delete(chunkIndex);
      if (!skipped) {
        this.uploadedChunkIndexes.add(chunkIndex);
      }
      this._recalcProgress();
      this._notify();
    }

    async start() {
      try {
        this._notify();
        this.fileHash = await computeFileHash(this.file);
        this.hashProgress = 100;
        this._notify();

        const activeCount = Array.from(activeFiles.values()).filter(
          (u) => u.status === STATUS.UPLOADING
        ).length;

        if (activeCount >= MAX_CONCURRENT_FILES) {
          this._setStatus(STATUS.PENDING);
          activeFiles.set(this.uploadId, this);
          return;
        }

        activeFiles.set(this.uploadId, this);
        this._setStatus(STATUS.UPLOADING);

        await this._queryAndProceed();
      } catch (err) {
        if (this.canceled) return;
        this._setStatus(STATUS.FAILED);
        this.callbacks.onError?.(err.message || '哈希计算失败');
      }
    }

    async _queryAndProceed() {
      const statusRes = await checkStatusRequest(
        this.fileHash,
        this.totalChunks,
        this.file.name
      );

      if (statusRes.code !== 0) {
        throw new Error(statusRes.message || '查询状态失败');
      }

      const data = statusRes.data;

      if (data.status === 'uploaded') {
        for (let i = 0; i < this.totalChunks; i++) {
          this.uploadedChunkIndexes.add(i);
        }
        this._recalcProgress();
        this._setStatus(STATUS.SUCCESS);
        this.callbacks.onSuccess?.();
        activeFiles.delete(this.uploadId);
        return;
      }

      if (data.uploadedChunks && data.uploadedChunks.length > 0) {
        for (const idx of data.uploadedChunks) {
          this.uploadedChunkIndexes.add(idx);
        }
        this._recalcProgress();
        this._notify();
      }

      await this._uploadMissingChunks();
    }

    async _uploadMissingChunks() {
      if (this.canceled) return;
      if (this.userPaused) return;

      const missing = [];
      for (let i = 0; i < this.totalChunks; i++) {
        if (!this.uploadedChunkIndexes.has(i)) {
          missing.push(i);
        }
      }

      if (missing.length === 0) {
        await this._doMerge();
        return;
      }

      this.uploadQueue = missing;
      this.queueCursor = 0;

      const workers = [];
      const concurrency = Math.min(CONCURRENT_CHUNKS, missing.length);

      for (let w = 0; w < concurrency; w++) {
        workers.push(this._worker());
      }

      await Promise.all(workers);

      if (this.canceled) return;
      if (this.userPaused) return;
      if (this._mergeInProgress) return;

      if (this.uploadedChunkIndexes.size === this.totalChunks) {
        await this._doMerge();
      }
    }

    async _worker() {
      while (this.queueCursor < this.uploadQueue.length) {
        if (this.canceled) return;
        if (this.userPaused) return;

        const idx = this.uploadQueue[this.queueCursor++];

        if (this.uploadedChunkIndexes.has(idx)) continue;

        try {
          await this._uploadSingleChunk(idx, 0);
        } catch (err) {
          if (this.canceled || this.userPaused) return;

          if (err.name === 'AbortError') return;

          this.failedChunks.set(idx, err.message);
          this._setStatus(STATUS.FAILED);
          this.callbacks.onError?.(err.message || ('分片 ' + idx + ' 上传失败'));
          return;
        }
      }
    }

    async _uploadSingleChunk(chunkIndex, retry) {
      const start = chunkIndex * this.chunkSize;
      const end = Math.min(start + this.chunkSize, this.file.size);
      const chunkBlob = this.file.slice(start, end);

      const controller = new AbortController();
      this.abortControllers.set(chunkIndex, controller);

      try {
        const data = await uploadChunkXhr(
          this.fileHash,
          chunkIndex,
          this.totalChunks,
          chunkBlob,
          controller.signal,
          (loaded, total) => this._setUploadProgress(chunkIndex, loaded, total)
        );

        this.abortControllers.delete(chunkIndex);

        if (data.code !== 0) {
          throw new Error(data.message || ('分片 ' + chunkIndex + ' 上传失败'));
        }

        this._markChunkUploaded(chunkIndex, data.data.skipped);
      } catch (err) {
        this.abortControllers.delete(chunkIndex);
        this.uploadingChunkProgress.delete(chunkIndex);

        if (err.name === 'AbortError') {
          throw err;
        }

        if (retry < MAX_RETRY_TIMES) {
          return this._uploadSingleChunk(chunkIndex, retry + 1);
        }

        throw err;
      }
    }

    async _doMerge() {
      if (this.canceled) return;
      if (this._destroyed) return;
      if (this._mergeInProgress) return;

      this._mergeInProgress = true;

      try {
        const data = await mergeChunksRequest(
          this.fileHash,
          this.totalChunks,
          this.file.name,
          this.file.size
        );

        if (this._destroyed) return;

        if (data.code !== 0) {
          throw new Error(data.message || '合并失败');
        }

        this.uploadedChunkIndexes = new Set(
          Array.from({ length: this.totalChunks }, (_, i) => i)
        );
        this.uploadedBytes = this.file.size;
        this.progress = 100;
        this._setStatus(STATUS.SUCCESS);
        this.callbacks.onSuccess?.();
        activeFiles.delete(this.uploadId);
      } catch (err) {
        if (this.canceled || this._destroyed) return;
        this._mergeInProgress = false;
        this._setStatus(STATUS.FAILED);
        this.callbacks.onError?.(err.message || '合并失败');
      }
    }

    pause() {
      if (this.status !== STATUS.UPLOADING && this.status !== STATUS.HASHING) return;
      this.userPaused = true;
      this.abortControllers.forEach((ctrl) => ctrl.abort());
      this.abortControllers.clear();
      this._setStatus(STATUS.PAUSED);
    }

    async resume() {
      if (this.status !== STATUS.PAUSED) return;
      this.userPaused = false;
      this.paused = false;
      this._setStatus(STATUS.UPLOADING);

      try {
        const statusRes = await checkStatusRequest(
          this.fileHash,
          this.totalChunks,
          this.file.name
        );

        if (statusRes.code === 0 && statusRes.data.uploadedChunks) {
          for (const idx of statusRes.data.uploadedChunks) {
            this.uploadedChunkIndexes.add(idx);
          }
          this._recalcProgress();
          this._notify();
        }
      } catch (_) {}

      this._uploadMissingChunks();
    }

    async cancel() {
      if (this.canceled) return;
      this.canceled = true;
      this.userPaused = true;
      this._destroyed = true;

      this.abortControllers.forEach((ctrl) => ctrl.abort());
      this.abortControllers.clear();

      try {
        if (this.fileHash) {
          await cancelRequest(this.fileHash);
        }
      } catch (_) {}

      this._setStatus(STATUS.CANCELED);
      activeFiles.delete(this.uploadId);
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
  window._activeFiles = activeFiles;
})();
