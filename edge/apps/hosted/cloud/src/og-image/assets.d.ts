declare module "*.wasm" {
  const wasmModule: WebAssembly.Module | string;
  export default wasmModule;
}

declare module "*.bin" {
  const binaryData: ArrayBuffer | string;
  export default binaryData;
}
