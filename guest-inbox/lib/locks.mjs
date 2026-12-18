/** 串行执行器：用于需要原子读写的全量状态变更。 */
export class SerialLock {
  #tail = Promise.resolve();

  run(task) {
    const previous = this.#tail;
    let release;
    this.#tail = new Promise((resolve) => {
      release = resolve;
    });
    return previous
      .catch(() => {})
      .then(() => task())
      .finally(() => release());
  }
}

/** 键控互斥：同一个上传/文件同时只允许一个写请求。 */
export class KeyedLocks {
  #held = new Set();

  tryAcquire(key) {
    if (this.#held.has(key)) return null;
    this.#held.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#held.delete(key);
    };
  }

  isHeld(key) {
    return this.#held.has(key);
  }
}
