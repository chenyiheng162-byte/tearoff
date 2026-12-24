// Loads the Rust core (official Zcash crates compiled to WebAssembly) and speaks JSON to it.
export async function loadCore(source) {
  const bytes = source instanceof Uint8Array ? source : await (await fetch(source)).arrayBuffer()
  const { instance } = await WebAssembly.instantiate(bytes, {})
  const x = instance.exports
  return function call(request) {
    const input = new TextEncoder().encode(JSON.stringify(request))
    const ptr = x.tearoff_alloc(input.length)
    new Uint8Array(x.memory.buffer, ptr, input.length).set(input)
    const out = x.tearoff_call(ptr, input.length)
    const len = new DataView(x.memory.buffer).getUint32(out, true)
    const reply = JSON.parse(new TextDecoder().decode(new Uint8Array(x.memory.buffer, out + 4, len)))
    if (reply.error) throw new Error(reply.error)
    return reply.ok
  }
}
