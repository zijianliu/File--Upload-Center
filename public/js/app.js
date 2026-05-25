(function () {
  'use strict';

  const { FileUploader, UPLOAD_CONSTANTS, formatSize } = window;
  const { STATUS, MAX_CONCURRENT_FILES } = UPLOAD_CONSTANTS;

  const fileInput = document.getElementById('fileInput');
  const dropZone = document.getElementById('dropZone');
  const fileList = document.getElementById('fileList');

  const uploaders = new Map();
  let toastTimer = null;

  function showToast(msg) {
    let toast = document.querySelector('.toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'toast';
      document.body.appendChild(toast);
    }
    toast.textContent = msg;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2500);
  }

  function renderFileItem(uploader) {
    const id = uploader.uploadId;
    let item = document.getElementById('file-' + id);
    if (!item) {
      item = document.createElement('div');
      item.id = 'file-' + id;
      item.className = 'file-item';
      fileList.appendChild(item);
    }

    const statusText = {
      [STATUS.HASHING]: '计算哈希中',
      [STATUS.PENDING]: '排队中',
      [STATUS.UPLOADING]: '上传中',
      [STATUS.PAUSED]: '已暂停',
      [STATUS.SUCCESS]: '上传成功',
      [STATUS.FAILED]: '上传失败',
      [STATUS.CANCELED]: '已取消',
    };

    const statusClass = 'status-' + uploader.status;

    item.innerHTML = `
      <div class="file-header">
        <span class="file-name" title="${uploader.file.name}">${uploader.file.name}</span>
        <span class="file-status ${statusClass}">${statusText[uploader.status] || uploader.status}</span>
      </div>
      <div class="progress-bar">
        <div class="progress-fill" style="width:${uploader.progress}%"></div>
      </div>
      <div class="file-meta">
        <div class="info">
          <span>${formatSize(uploader.uploadedSize)} / ${formatSize(uploader.file.size)}</span>
          <span>${uploader.progress}%</span>
          <span>分片: ${uploader.uploadedChunks.size} / ${uploader.totalChunks}</span>
        </div>
        <div class="file-actions">
          ${renderActions(uploader)}
        </div>
      </div>
    `;

    attachActions(item, uploader);
  }

  function renderActions(uploader) {
    const s = uploader.status;
    const isFinal = s === STATUS.SUCCESS || s === STATUS.FAILED || s === STATUS.CANCELED;

    let actions = '';

    if (!isFinal) {
      if (s === STATUS.PAUSED) {
        actions += '<button class="btn btn-resume" data-action="resume">继续</button>';
      } else if (s === STATUS.UPLOADING || s === STATUS.HASHING) {
        actions += '<button class="btn btn-pause" data-action="pause">暂停</button>';
      }
      actions += '<button class="btn btn-cancel" data-action="cancel">取消</button>';
    }

    return actions;
  }

  function attachActions(item, uploader) {
    const pauseBtn = item.querySelector('[data-action="pause"]');
    const resumeBtn = item.querySelector('[data-action="resume"]');
    const cancelBtn = item.querySelector('[data-action="cancel"]');

    if (pauseBtn) {
      pauseBtn.onclick = () => uploader.pause();
    }
    if (resumeBtn) {
      resumeBtn.onclick = () => uploader.resume();
    }
    if (cancelBtn) {
      cancelBtn.onclick = () => {
        uploader.cancel();
        uploaders.delete(uploader.uploadId);
      };
    }
  }

  function handleFiles(files) {
    const fileArr = Array.from(files);
    if (fileArr.length === 0) return;

    fileArr.forEach((file) => {
      const activeCount = Array.from(uploaders.values()).filter(
        (u) => u.status === STATUS.UPLOADING || u.status === STATUS.HASHING
      ).length;

      const callbacks = {
        onStatusChange: () => renderFileItem(uploader),
        onProgress: () => renderFileItem(uploader),
        onSuccess: () => {
          renderFileItem(uploader);
          showToast(`${file.name} 上传成功`);
          tryProcessNextPending();
        },
        onError: (msg) => {
          renderFileItem(uploader);
          showToast(`${file.name}: ${msg}`);
          tryProcessNextPending();
        },
      };

      const uploader = new FileUploader(file, callbacks);
      uploaders.set(uploader.uploadId, uploader);
      renderFileItem(uploader);
      uploader.start();
    });
  }

  function tryProcessNextPending() {
    const activeCount = Array.from(uploaders.values()).filter(
      (u) => u.status === STATUS.UPLOADING
    ).length;
    if (activeCount >= MAX_CONCURRENT_FILES) return;

    for (const u of uploaders.values()) {
      if (u.status === STATUS.PENDING) {
        u.status = STATUS.UPLOADING;
        renderFileItem(u);
        u.checkStatus().then(async (statusRes) => {
          if (statusRes.status === 'uploaded') {
            u.uploadedChunks = new Set(
              Array.from({ length: u.totalChunks }, (_, i) => i)
            );
            u.progress = 100;
            u.uploadedSize = u.file.size;
            u.status = STATUS.SUCCESS;
            renderFileItem(u);
            showToast(`${u.file.name} 秒传成功`);
            tryProcessNextPending();
            return;
          }
          if (statusRes.uploadedChunks) {
            u.uploadedChunks = new Set([
              ...u.uploadedChunks,
              ...statusRes.uploadedChunks,
            ]);
          }
          await u.uploadMissingChunks();
        }).catch((err) => {
          u.status = STATUS.FAILED;
          renderFileItem(u);
          showToast(`${u.file.name}: ${err.message}`);
        });
        break;
      }
    }
  }

  dropZone.addEventListener('click', () => fileInput.click());

  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('drag-over');
  });

  dropZone.addEventListener('dragleave', () => {
    dropZone.classList.remove('drag-over');
  });

  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('drag-over');
    handleFiles(e.dataTransfer.files);
  });

  fileInput.addEventListener('change', (e) => {
    handleFiles(e.target.files);
    fileInput.value = '';
  });
})();
