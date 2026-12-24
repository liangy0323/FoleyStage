/**
 * 运行在独立 AudioWorklet 音频线程中的 PCM 采集处理器。
 * 攒满 1024 采样点后通过 Transferable ArrayBuffer 移交主线程，避免 128 帧高频消息抖动。
 */
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunkSize = 1024;
    this.buffer = new Float32Array(this.chunkSize);
    this.cursor = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel || channel.length === 0) return true;

    let offset = 0;
    while (offset < channel.length) {
      const space = this.chunkSize - this.cursor;
      const copyCount = Math.min(space, channel.length - offset);
      this.buffer.set(channel.subarray(offset, offset + copyCount), this.cursor);
      this.cursor += copyCount;
      offset += copyCount;

      if (this.cursor >= this.chunkSize) {
        const chunk = this.buffer;
        this.port.postMessage(chunk, [chunk.buffer]);
        this.buffer = new Float32Array(this.chunkSize);
        this.cursor = 0;
      }
    }

    return true;
  }
}

registerProcessor('foleystage-pcm-capture', PcmCaptureProcessor);
