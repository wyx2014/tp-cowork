/** 等待视频将一帧交给合成器。不可见页面可能不调回调，超时后使用已经解码的帧。 */
export function waitForVideoFrame(video: HTMLVideoElement, ready: () => void): () => void {
  if (typeof video.requestVideoFrameCallback !== 'function') {
    ready();
    return () => {};
  }

  const cancel = (): void => {
    clearTimeout(timer);
    video.cancelVideoFrameCallback(frame);
  };
  const show = (): void => {
    cancel();
    ready();
  };
  const frame = video.requestVideoFrameCallback(show);
  const timer = setTimeout(show, 200);
  return cancel;
}
