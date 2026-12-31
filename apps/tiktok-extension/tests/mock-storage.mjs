export function area() {
  let data = {};
  return {
    async setAccessLevel() {},
    async get(keys) {
      return structuredClone(Object.fromEntries([keys].flat().filter(k => k in data).map(k => [k, data[k]])));
    },
    async set(value) { Object.assign(data, structuredClone(value)); },
    async clear() { data = {}; }
  };
}
