/* @ts-self-types="./soundkit_flac.d.ts" */

export class Decoder {
    static __wrap(ptr) {
        const obj = Object.create(Decoder.prototype);
        obj.__wbg_ptr = ptr;
        DecoderFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        DecoderFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_decoder_free(ptr, 0);
    }
    /**
     * Final EOF/drain call. The decoder should not be reused after this.
     * @returns {Array<any>}
     */
    flush() {
        const ret = wasm.decoder_flush(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @returns {Decoder}
     */
    static newAuto() {
        const ret = wasm.decoder_newAuto();
        return Decoder.__wrap(ret);
    }
    /**
     * @param {number} sample_rate
     * @param {number} channels
     * @returns {Decoder}
     */
    static newRawLinear16(sample_rate, channels) {
        const ret = wasm.decoder_newRawLinear16(sample_rate, channels);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return Decoder.__wrap(ret[0]);
    }
    /**
     * @param {number} sample_rate
     * @param {number} channels
     * @returns {Decoder}
     */
    static newRawLinear32(sample_rate, channels) {
        const ret = wasm.decoder_newRawLinear32(sample_rate, channels);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return Decoder.__wrap(ret[0]);
    }
    /**
     * @param {string} format
     * @returns {Decoder}
     */
    static newWithFormat(format) {
        const ptr0 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.decoder_newWithFormat(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return Decoder.__wrap(ret[0]);
    }
    constructor() {
        const ret = wasm.decoder_new();
        this.__wbg_ptr = ret;
        DecoderFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Push arbitrary encoded bytes and receive all PCM frames currently available.
     *
     * This method drains decoder output after each push. Use `flush()` once at EOF
     * to force final container/codec drain.
     * @param {Uint8Array} bytes
     * @returns {Array<any>}
     */
    push(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.decoder_push(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
}
if (Symbol.dispose) Decoder.prototype[Symbol.dispose] = Decoder.prototype.free;

export class WasmAudioContentCipher {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmAudioContentCipherFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmaudiocontentcipher_free(ptr, 0);
    }
    /**
     * @param {Uint8Array} key
     */
    constructor(key) {
        const ptr0 = passArray8ToWasm0(key, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmaudiocontentcipher_new(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        WasmAudioContentCipherFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @param {number} expected_key_epoch
     * @param {Uint8Array} envelope
     * @param {Uint8Array} authenticated_data
     * @returns {Uint8Array}
     */
    open(expected_key_epoch, envelope, authenticated_data) {
        const ptr0 = passArray8ToWasm0(envelope, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(authenticated_data, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.wasmaudiocontentcipher_open(this.__wbg_ptr, expected_key_epoch, ptr0, len0, ptr1, len1);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @param {number} key_epoch
     * @param {Uint8Array} nonce
     * @param {Uint8Array} plaintext
     * @param {Uint8Array} authenticated_data
     * @returns {Uint8Array}
     */
    seal(key_epoch, nonce, plaintext, authenticated_data) {
        const ptr0 = passArray8ToWasm0(nonce, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(plaintext, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray8ToWasm0(authenticated_data, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.wasmaudiocontentcipher_seal(this.__wbg_ptr, key_epoch, ptr0, len0, ptr1, len1, ptr2, len2);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
}
if (Symbol.dispose) WasmAudioContentCipher.prototype[Symbol.dispose] = WasmAudioContentCipher.prototype.free;

/**
 * Opens the endpoint-specific envelope that transports an audio content key.
 *
 * The wrapping key comes from P-256 ECDH and HKDF-SHA256. The caller supplies
 * the canonical key-exchange context as additional authenticated data.
 */
export class WasmAudioContentKeyUnwrapper {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmAudioContentKeyUnwrapperFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmaudiocontentkeyunwrapper_free(ptr, 0);
    }
    /**
     * @param {Uint8Array} key
     */
    constructor(key) {
        const ptr0 = passArray8ToWasm0(key, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmaudiocontentkeyunwrapper_new(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        WasmAudioContentKeyUnwrapperFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @param {Uint8Array} nonce
     * @param {Uint8Array} ciphertext
     * @param {Uint8Array} authenticated_data
     * @returns {Uint8Array}
     */
    open(nonce, ciphertext, authenticated_data) {
        const ptr0 = passArray8ToWasm0(nonce, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(ciphertext, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray8ToWasm0(authenticated_data, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.wasmaudiocontentkeyunwrapper_open(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @param {Uint8Array} nonce
     * @param {Uint8Array} plaintext
     * @param {Uint8Array} authenticated_data
     * @returns {Uint8Array}
     */
    seal(nonce, plaintext, authenticated_data) {
        const ptr0 = passArray8ToWasm0(nonce, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ptr1 = passArray8ToWasm0(plaintext, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ptr2 = passArray8ToWasm0(authenticated_data, wasm.__wbindgen_malloc);
        const len2 = WASM_VECTOR_LEN;
        const ret = wasm.wasmaudiocontentkeyunwrapper_seal(this.__wbg_ptr, ptr0, len0, ptr1, len1, ptr2, len2);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
}
if (Symbol.dispose) WasmAudioContentKeyUnwrapper.prototype[Symbol.dispose] = WasmAudioContentKeyUnwrapper.prototype.free;

/**
 * Format-detecting decode, normalization, and hashing in one bounded session.
 */
export class WasmCanonicalPcmDecoder {
    static __wrap(ptr) {
        const obj = Object.create(WasmCanonicalPcmDecoder.prototype);
        obj.__wbg_ptr = ptr;
        WasmCanonicalPcmDecoderFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmCanonicalPcmDecoderFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmcanonicalpcmdecoder_free(ptr, 0);
    }
    /**
     * Drain decoder and normalizer tails and finalize the source identity.
     * @returns {any}
     */
    finish() {
        const ret = wasm.wasmcanonicalpcmdecoder_finish(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @returns {WasmCanonicalPcmDecoder}
     */
    static newAuto() {
        const ret = wasm.wasmcanonicalpcmdecoder_newAuto();
        return WasmCanonicalPcmDecoder.__wrap(ret);
    }
    /**
     * @param {number} sample_rate
     * @param {number} channels
     * @returns {WasmCanonicalPcmDecoder}
     */
    static newRawLinear16(sample_rate, channels) {
        const ret = wasm.wasmcanonicalpcmdecoder_newRawLinear16(sample_rate, channels);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return WasmCanonicalPcmDecoder.__wrap(ret[0]);
    }
    /**
     * @param {string} format
     * @returns {WasmCanonicalPcmDecoder}
     */
    static newWithFormat(format) {
        const ptr0 = passStringToWasm0(format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmcanonicalpcmdecoder_newWithFormat(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return WasmCanonicalPcmDecoder.__wrap(ret[0]);
    }
    constructor() {
        const ret = wasm.wasmcanonicalpcmdecoder_new();
        this.__wbg_ptr = ret;
        WasmCanonicalPcmDecoderFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Decode one bounded source byte range.
     * @param {Uint8Array} bytes
     * @returns {any}
     */
    push(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmcanonicalpcmdecoder_push(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
}
if (Symbol.dispose) WasmCanonicalPcmDecoder.prototype[Symbol.dispose] = WasmCanonicalPcmDecoder.prototype.free;

export class WasmFlacEncoder {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmFlacEncoderFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmflacencoder_free(ptr, 0);
    }
    /**
     * @param {Float32Array} planar
     * @param {number} frames_per_channel
     * @returns {Uint8Array}
     */
    encodePlanarF32(planar, frames_per_channel) {
        const ptr0 = passArrayF32ToWasm0(planar, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmflacencoder_encodePlanarF32(this.__wbg_ptr, ptr0, len0, frames_per_channel);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Signal EOF and drain the final FLAC packet.
     * The encoder can buffer a short final block until this call.
     * @returns {Uint8Array}
     */
    finish() {
        const ret = wasm.wasmflacencoder_finish(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @param {number} sample_rate
     * @param {number} channels
     * @param {number} bits_per_sample
     * @param {number} frame_size
     * @param {number} compression_level
     */
    constructor(sample_rate, channels, bits_per_sample, frame_size, compression_level) {
        const ret = wasm.wasmflacencoder_new(sample_rate, channels, bits_per_sample, frame_size, compression_level);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        WasmFlacEncoderFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    reset() {
        const ret = wasm.wasmflacencoder_reset(this.__wbg_ptr);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * Return the current STREAMINFO metadata block. After finish() this
     * contains the final sample count and PCM MD5.
     * @returns {Uint8Array}
     */
    streamHeader() {
        const ret = wasm.wasmflacencoder_streamHeader(this.__wbg_ptr);
        return ret;
    }
}
if (Symbol.dispose) WasmFlacEncoder.prototype[Symbol.dispose] = WasmFlacEncoder.prototype.free;

/**
 * Persistent raw-FLAC packet decoder for low-latency transports.
 *
 * Each call consumes one raw FLAC frame and returns one interleaved PCM
 * block. The decoder and its PCM allocation are reused across calls.
 */
export class WasmFlacFrameDecoder {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmFlacFrameDecoderFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmflacframedecoder_free(ptr, 0);
    }
    /**
     * Decode a packet already copied into `inputPacketView`.
     * @param {number} packet_length
     * @returns {number}
     */
    decodeBuffered(packet_length) {
        const ret = wasm.wasmflacframedecoder_decodeBuffered(this.__wbg_ptr, packet_length);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return ret[0] >>> 0;
    }
    /**
     * Decode one packet and return an ephemeral zero-copy PCM view.
     *
     * The view must be consumed before another call into WebAssembly that can
     * grow memory, and its samples are overwritten by the next decode call.
     * Use `decodeInterleavedI32` when the returned PCM must be retained.
     * @param {Uint8Array} packet
     * @returns {Int32Array}
     */
    decodeInterleavedI32View(packet) {
        const ptr0 = passArray8ToWasm0(packet, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmflacframedecoder_decodeInterleavedI32View(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Decode exactly one raw FLAC frame into interleaved PCM.
     * @param {Uint8Array} packet
     * @returns {Int32Array}
     */
    decodeInterleavedI32(packet) {
        const ptr0 = passArray8ToWasm0(packet, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmflacframedecoder_decodeInterleavedI32(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Return the persistent decoded PCM output buffer.
     *
     * Its samples are overwritten by the next decode call. Reacquire the view
     * after any unrelated call that can grow WebAssembly memory.
     * @returns {Int32Array}
     */
    decodedPcmView() {
        const ret = wasm.wasmflacframedecoder_decodedPcmView(this.__wbg_ptr);
        return ret;
    }
    /**
     * Return the reusable encoded-packet input buffer.
     *
     * Copy one packet into this view, then call `decodeBuffered` with its byte
     * length. Reacquire the view after any unrelated call that can grow
     * WebAssembly memory.
     * @returns {Uint8Array}
     */
    inputPacketView() {
        const ret = wasm.wasmflacframedecoder_inputPacketView(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {number} sample_rate
     * @param {number} channels
     * @param {number} bits_per_sample
     * @param {number} frame_size
     */
    constructor(sample_rate, channels, bits_per_sample, frame_size) {
        const ret = wasm.wasmflacframedecoder_new(sample_rate, channels, bits_per_sample, frame_size);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        WasmFlacFrameDecoderFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @returns {number}
     */
    get packetCapacity() {
        const ret = wasm.wasmflacframedecoder_packetCapacity(this.__wbg_ptr);
        return ret >>> 0;
    }
    reset() {
        const ret = wasm.wasmflacframedecoder_reset(this.__wbg_ptr);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @returns {number}
     */
    get sampleCount() {
        const ret = wasm.wasmflacframedecoder_sampleCount(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @param {boolean} enabled
     */
    setVerifyChecksums(enabled) {
        wasm.wasmflacframedecoder_setVerifyChecksums(this.__wbg_ptr, enabled);
    }
}
if (Symbol.dispose) WasmFlacFrameDecoder.prototype[Symbol.dispose] = WasmFlacFrameDecoder.prototype.free;

/**
 * Persistent raw-FLAC packet encoder for low-latency transports.
 *
 * Each call consumes exactly one configured PCM block and returns one raw
 * FLAC frame. The encoder and its packet allocation are reused across calls.
 */
export class WasmFlacFrameEncoder {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmFlacFrameEncoderFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmflacframeencoder_free(ptr, 0);
    }
    /**
     * Encode `inputPcmView` and return an ephemeral zero-copy packet view.
     * @returns {Uint8Array}
     */
    encodeBufferedView() {
        const ret = wasm.wasmflacframeencoder_encodeBufferedView(this.__wbg_ptr);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Encode one block and return an ephemeral zero-copy view of the packet.
     *
     * The view must be consumed before another call into WebAssembly that can
     * grow memory, and its bytes are overwritten by the next encode call. Use
     * `encodeInterleavedI32` when the returned packet must be retained.
     * @param {Int32Array} interleaved
     * @returns {Uint8Array}
     */
    encodeInterleavedI32View(interleaved) {
        const ptr0 = passArray32ToWasm0(interleaved, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmflacframeencoder_encodeInterleavedI32View(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Encode exactly one interleaved PCM block into one raw FLAC frame.
     * @param {Int32Array} interleaved
     * @returns {Uint8Array}
     */
    encodeInterleavedI32(interleaved) {
        const ptr0 = passArray32ToWasm0(interleaved, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmflacframeencoder_encodeInterleavedI32(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Return the reusable PCM input block for the buffer-reusing API.
     *
     * Fill this view, then call `encodeBufferedView`. WebAssembly memory growth
     * invalidates the view, so reacquire it after calling unrelated Wasm APIs
     * that can allocate.
     * @returns {Int32Array}
     */
    inputPcmView() {
        const ret = wasm.wasmflacframeencoder_inputPcmView(this.__wbg_ptr);
        return ret;
    }
    /**
     * @param {number} sample_rate
     * @param {number} channels
     * @param {number} bits_per_sample
     * @param {number} frame_size
     * @param {number} compression_level
     */
    constructor(sample_rate, channels, bits_per_sample, frame_size, compression_level) {
        const ret = wasm.wasmflacframeencoder_new(sample_rate, channels, bits_per_sample, frame_size, compression_level);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        WasmFlacFrameEncoderFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    reset() {
        wasm.wasmflacframeencoder_reset(this.__wbg_ptr);
    }
    /**
     * @returns {number}
     */
    get sampleCount() {
        const ret = wasm.wasmflacframeencoder_sampleCount(this.__wbg_ptr);
        return ret >>> 0;
    }
}
if (Symbol.dispose) WasmFlacFrameEncoder.prototype[Symbol.dispose] = WasmFlacFrameEncoder.prototype.free;

/**
 * Bounded incremental SHA-256 for browser streams that are not otherwise
 * passing through a SoundKit import encoder.
 */
export class WasmSha256 {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmSha256Finalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmsha256_free(ptr, 0);
    }
    /**
     * @returns {string}
     */
    finish() {
        let deferred2_0;
        let deferred2_1;
        try {
            const ret = wasm.wasmsha256_finish(this.__wbg_ptr);
            var ptr1 = ret[0];
            var len1 = ret[1];
            if (ret[3]) {
                ptr1 = 0; len1 = 0;
                throw takeFromExternrefTable0(ret[2]);
            }
            deferred2_0 = ptr1;
            deferred2_1 = len1;
            return getStringFromWasm0(ptr1, len1);
        } finally {
            wasm.__wbindgen_free(deferred2_0, deferred2_1, 1);
        }
    }
    constructor() {
        const ret = wasm.wasmsha256_new();
        this.__wbg_ptr = ret;
        WasmSha256Finalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @param {Uint8Array} bytes
     */
    update(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmsha256_update(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
}
if (Symbol.dispose) WasmSha256.prototype[Symbol.dispose] = WasmSha256.prototype.free;

export class WasmSoundKitFrameDecoder {
    static __wrap(ptr) {
        const obj = Object.create(WasmSoundKitFrameDecoder.prototype);
        obj.__wbg_ptr = ptr;
        WasmSoundKitFrameDecoderFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmSoundKitFrameDecoderFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmsoundkitframedecoder_free(ptr, 0);
    }
    /**
     * @returns {number}
     */
    bufferedBytes() {
        const ret = wasm.wasmsoundkitframedecoder_bufferedBytes(this.__wbg_ptr);
        return ret >>> 0;
    }
    clearKey() {
        wasm.wasmsoundkitframedecoder_clearKey(this.__wbg_ptr);
    }
    finish() {
        const ret = wasm.wasmsoundkitframedecoder_finish(this.__wbg_ptr);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @returns {WasmSoundKitFrameDecoder}
     */
    static newUnencrypted() {
        const ret = wasm.wasmsoundkitframedecoder_newUnencrypted();
        return WasmSoundKitFrameDecoder.__wrap(ret);
    }
    /**
     * @param {string} key
     * @returns {WasmSoundKitFrameDecoder}
     */
    static newWithDecimalKey(key) {
        const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmsoundkitframedecoder_newWithDecimalKey(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return WasmSoundKitFrameDecoder.__wrap(ret[0]);
    }
    /**
     * @param {Uint8Array} key
     * @returns {WasmSoundKitFrameDecoder}
     */
    static newWithKeyBytes(key) {
        const ptr0 = passArray8ToWasm0(key, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmsoundkitframedecoder_newWithKeyBytes(ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return WasmSoundKitFrameDecoder.__wrap(ret[0]);
    }
    constructor() {
        const ret = wasm.wasmsoundkitframedecoder_new();
        this.__wbg_ptr = ret;
        WasmSoundKitFrameDecoderFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @param {Uint8Array} bytes
     * @returns {Array<any>}
     */
    push(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmsoundkitframedecoder_push(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    reset() {
        wasm.wasmsoundkitframedecoder_reset(this.__wbg_ptr);
    }
    /**
     * @param {string} key
     */
    setDecimalKey(key) {
        const ptr0 = passStringToWasm0(key, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmsoundkitframedecoder_setDecimalKey(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @param {Uint8Array} key
     */
    setKeyBytes(key) {
        const ptr0 = passArray8ToWasm0(key, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmsoundkitframedecoder_setKeyBytes(this.__wbg_ptr, ptr0, len0);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
}
if (Symbol.dispose) WasmSoundKitFrameDecoder.prototype[Symbol.dispose] = WasmSoundKitFrameDecoder.prototype.free;

/**
 * A stored SoundKit v2 stream, decoded back to interleaved 16-bit PCM.
 *
 * The browser could already write one of these — the library encoder puts
 * a track down as framed Opus, and a lossless import as framed FLAC beside
 * it — but nothing could read one back, so a page that wanted a waveform
 * or a transport had to deframe and then decode packet by packet, and
 * arrive at its own answer for how a 24-bit frame becomes 16.
 *
 * `SoundKitV2Decoder` already answers all of that in one place, including
 * the width reduction. This is that decoder, reachable.
 */
export class WasmSoundKitV2Decoder {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmSoundKitV2DecoderFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmsoundkitv2decoder_free(ptr, 0);
    }
    /**
     * @returns {number}
     */
    bufferedBytes() {
        const ret = wasm.wasmsoundkitv2decoder_bufferedBytes(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    get channels() {
        const ret = wasm.wasmsoundkitv2decoder_channels(this.__wbg_ptr);
        return ret;
    }
    finish() {
        const ret = wasm.wasmsoundkitv2decoder_finish(this.__wbg_ptr);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    constructor() {
        const ret = wasm.wasmsoundkitv2decoder_new();
        this.__wbg_ptr = ret;
        WasmSoundKitV2DecoderFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * Decode interleaved float32 PCM without an intermediate PCM16 conversion.
     * @param {Uint8Array} bytes
     * @returns {Float32Array}
     */
    pushFloat(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmsoundkitv2decoder_pushFloat(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * Feeds the next slice of the stream and takes whatever it completes.
     *
     * The stream may be cut anywhere; a frame split across two calls is
     * held until the rest of it arrives. Returns interleaved samples,
     * empty when the slice completed no frame.
     * @param {Uint8Array} bytes
     * @returns {Int16Array}
     */
    push(bytes) {
        const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmsoundkitv2decoder_push(this.__wbg_ptr, ptr0, len0);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    reset() {
        wasm.wasmsoundkitv2decoder_reset(this.__wbg_ptr);
    }
    /**
     * The rate and channel count the last frame declared.
     * @returns {number}
     */
    get sampleRate() {
        const ret = wasm.wasmsoundkitv2decoder_sampleRate(this.__wbg_ptr);
        return ret >>> 0;
    }
}
if (Symbol.dispose) WasmSoundKitV2Decoder.prototype[Symbol.dispose] = WasmSoundKitV2Decoder.prototype.free;

/**
 * Incremental RIFF/RF64 PCM writer. The final frame count makes the first
 * emitted header exact, so browser streams never need a complete WAV buffer.
 */
export class WasmWavEncoder {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        WasmWavEncoderFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_wasmwavencoder_free(ptr, 0);
    }
    /**
     * @param {Float32Array} planar
     * @param {number} frames_per_channel
     * @returns {Uint8Array}
     */
    encodePlanarF32(planar, frames_per_channel) {
        const ptr0 = passArrayF32ToWasm0(planar, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmwavencoder_encodePlanarF32(this.__wbg_ptr, ptr0, len0, frames_per_channel);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @param {Int16Array} planar
     * @param {number} frames_per_channel
     * @returns {Uint8Array}
     */
    encodePlanarI16(planar, frames_per_channel) {
        const ptr0 = passArray16ToWasm0(planar, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmwavencoder_encodePlanarI16(this.__wbg_ptr, ptr0, len0, frames_per_channel);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    /**
     * @param {Int32Array} planar
     * @param {number} frames_per_channel
     * @returns {Uint8Array}
     */
    encodePlanarI32(planar, frames_per_channel) {
        const ptr0 = passArray32ToWasm0(planar, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmwavencoder_encodePlanarI32(this.__wbg_ptr, ptr0, len0, frames_per_channel);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        return takeFromExternrefTable0(ret[0]);
    }
    finish() {
        const ret = wasm.wasmwavencoder_finish(this.__wbg_ptr);
        if (ret[1]) {
            throw takeFromExternrefTable0(ret[0]);
        }
    }
    /**
     * @returns {number}
     */
    get framesWritten() {
        const ret = wasm.wasmwavencoder_framesWritten(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {Uint8Array}
     */
    header() {
        const ret = wasm.wasmwavencoder_header(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {boolean}
     */
    get isRf64() {
        const ret = wasm.wasmwavencoder_isRf64(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @param {number} sample_rate
     * @param {number} channels
     * @param {string} sample_format
     * @param {number} total_frames
     */
    constructor(sample_rate, channels, sample_format, total_frames) {
        const ptr0 = passStringToWasm0(sample_format, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        const ret = wasm.wasmwavencoder_new(sample_rate, channels, ptr0, len0, total_frames);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        WasmWavEncoderFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @returns {number}
     */
    get totalFrames() {
        const ret = wasm.wasmwavencoder_totalFrames(this.__wbg_ptr);
        return ret;
    }
}
if (Symbol.dispose) WasmWavEncoder.prototype[Symbol.dispose] = WasmWavEncoder.prototype.free;

/**
 * @param {string} session_context
 * @param {string} transport_session_id
 * @param {number} config_generation
 * @param {string} epoch_id
 * @param {string} pts_samples
 * @param {number} sample_rate
 * @param {number} frame_count
 * @param {number} group_count
 * @param {number} group_id
 * @param {number} group_index
 * @param {number} channel_start
 * @param {number} channel_count
 * @param {number} payload_kind
 * @param {number} sample_format
 * @param {number} flags
 * @returns {Uint8Array}
 */
export function buildAudioGroupAssociatedData(session_context, transport_session_id, config_generation, epoch_id, pts_samples, sample_rate, frame_count, group_count, group_id, group_index, channel_start, channel_count, payload_kind, sample_format, flags) {
    const ptr0 = passStringToWasm0(session_context, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passStringToWasm0(transport_session_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len1 = WASM_VECTOR_LEN;
    const ptr2 = passStringToWasm0(epoch_id, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len2 = WASM_VECTOR_LEN;
    const ptr3 = passStringToWasm0(pts_samples, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len3 = WASM_VECTOR_LEN;
    const ret = wasm.buildAudioGroupAssociatedData(ptr0, len0, ptr1, len1, config_generation, ptr2, len2, ptr3, len3, sample_rate, frame_count, group_count, group_id, group_index, channel_start, channel_count, payload_kind, sample_format, flags);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * @param {number} encoding
 * @param {number} payload_size
 * @param {number} sample_size
 * @param {number} sample_rate
 * @param {number} channels
 * @param {number} bits_per_sample
 * @param {number} pts
 * @returns {Uint8Array}
 */
export function buildSoundKitFrameHeaderV2(encoding, payload_size, sample_size, sample_rate, channels, bits_per_sample, pts) {
    const ret = wasm.buildSoundKitFrameHeaderV2(encoding, payload_size, sample_size, sample_rate, channels, bits_per_sample, pts);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * @param {number} encoding
 * @param {Uint8Array} payload
 * @param {number} sample_size
 * @param {number} sample_rate
 * @param {number} channels
 * @param {number} bits_per_sample
 * @param {number} pts
 * @returns {Uint8Array}
 */
export function buildSoundKitFrameV2(encoding, payload, sample_size, sample_rate, channels, bits_per_sample, pts) {
    const ptr0 = passArray8ToWasm0(payload, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.buildSoundKitFrameV2(encoding, ptr0, len0, sample_size, sample_rate, channels, bits_per_sample, pts);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return takeFromExternrefTable0(ret[0]);
}

/**
 * Return the current WebAssembly linear-memory size in bytes.
 * @returns {number}
 */
export function wasmMemoryBytes() {
    const ret = wasm.wasmMemoryBytes();
    return ret >>> 0;
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_memory_3f8442e22540244f: function() {
            const ret = wasm.memory;
            return ret;
        },
        __wbg___wbindgen_throw_5d9e815e6fdf150f: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_buffer_60eec204070b2802: function(arg0) {
            const ret = arg0.buffer;
            return ret;
        },
        __wbg_byteLength_0ddb1795e2c7e689: function(arg0) {
            const ret = arg0.byteLength;
            return ret;
        },
        __wbg_new_1da3429bc3c4541c: function(arg0) {
            const ret = new Uint8Array(arg0);
            return ret;
        },
        __wbg_new_bebc3f4757acf305: function() {
            const ret = new Object();
            return ret;
        },
        __wbg_new_ffa92086ea89f79c: function() {
            const ret = new Array();
            return ret;
        },
        __wbg_new_from_slice_2221cabb71753908: function(arg0, arg1) {
            const ret = new Float32Array(getArrayF32FromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_new_from_slice_43250112768f8b7c: function(arg0, arg1) {
            const ret = new Int16Array(getArrayI16FromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_new_from_slice_4ee02165f9de919e: function(arg0, arg1) {
            const ret = new Uint8Array(getArrayU8FromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_new_from_slice_ced81ae1cc9810d0: function(arg0, arg1) {
            const ret = new Int32Array(getArrayI32FromWasm0(arg0, arg1));
            return ret;
        },
        __wbg_new_with_length_5ffeddb9d9fbb96f: function(arg0) {
            const ret = new Uint8Array(arg0 >>> 0);
            return ret;
        },
        __wbg_push_bfdf956ba476f65b: function(arg0, arg1) {
            const ret = arg0.push(arg1);
            return ret;
        },
        __wbg_set_a377297433dfea63: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = Reflect.set(arg0, arg1, arg2);
            return ret;
        }, arguments); },
        __wbindgen_generic_0000000000000001: function(arg0) {
            // Cast intrinsic for `F64 -> Externref`.
            const ret = arg0;
            return ret;
        },
        __wbindgen_generic_0000000000000002: function(arg0, arg1) {
            // Cast intrinsic for `Ref(Slice(I32)) -> NamedExternref("Int32Array")`.
            const ret = getArrayI32FromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_generic_0000000000000003: function(arg0, arg1) {
            // Cast intrinsic for `Ref(Slice(U8)) -> NamedExternref("Uint8Array")`.
            const ret = getArrayU8FromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_generic_0000000000000004: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    return {
        __proto__: null,
        "./soundkit_flac_bg.js": import0,
    };
}

const DecoderFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_decoder_free(ptr, 1));
const WasmAudioContentCipherFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmaudiocontentcipher_free(ptr, 1));
const WasmAudioContentKeyUnwrapperFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmaudiocontentkeyunwrapper_free(ptr, 1));
const WasmCanonicalPcmDecoderFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmcanonicalpcmdecoder_free(ptr, 1));
const WasmFlacEncoderFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmflacencoder_free(ptr, 1));
const WasmFlacFrameDecoderFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmflacframedecoder_free(ptr, 1));
const WasmFlacFrameEncoderFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmflacframeencoder_free(ptr, 1));
const WasmSha256Finalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmsha256_free(ptr, 1));
const WasmSoundKitFrameDecoderFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmsoundkitframedecoder_free(ptr, 1));
const WasmSoundKitV2DecoderFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmsoundkitv2decoder_free(ptr, 1));
const WasmWavEncoderFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_wasmwavencoder_free(ptr, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function getArrayF32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayI16FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getInt16ArrayMemory0().subarray(ptr / 2, ptr / 2 + len);
}

function getArrayI32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getInt32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedFloat32ArrayMemory0 = null;
function getFloat32ArrayMemory0() {
    if (cachedFloat32ArrayMemory0 === null || cachedFloat32ArrayMemory0.byteLength === 0) {
        cachedFloat32ArrayMemory0 = new Float32Array(wasm.memory.buffer);
    }
    return cachedFloat32ArrayMemory0;
}

let cachedInt16ArrayMemory0 = null;
function getInt16ArrayMemory0() {
    if (cachedInt16ArrayMemory0 === null || cachedInt16ArrayMemory0.byteLength === 0) {
        cachedInt16ArrayMemory0 = new Int16Array(wasm.memory.buffer);
    }
    return cachedInt16ArrayMemory0;
}

let cachedInt32ArrayMemory0 = null;
function getInt32ArrayMemory0() {
    if (cachedInt32ArrayMemory0 === null || cachedInt32ArrayMemory0.byteLength === 0) {
        cachedInt32ArrayMemory0 = new Int32Array(wasm.memory.buffer);
    }
    return cachedInt32ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    return decodeText(ptr >>> 0, len);
}

let cachedUint16ArrayMemory0 = null;
function getUint16ArrayMemory0() {
    if (cachedUint16ArrayMemory0 === null || cachedUint16ArrayMemory0.byteLength === 0) {
        cachedUint16ArrayMemory0 = new Uint16Array(wasm.memory.buffer);
    }
    return cachedUint16ArrayMemory0;
}

let cachedUint32ArrayMemory0 = null;
function getUint32ArrayMemory0() {
    if (cachedUint32ArrayMemory0 === null || cachedUint32ArrayMemory0.byteLength === 0) {
        cachedUint32ArrayMemory0 = new Uint32Array(wasm.memory.buffer);
    }
    return cachedUint32ArrayMemory0;
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function passArray16ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 2, 2) >>> 0;
    getUint16ArrayMemory0().set(arg, ptr / 2);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArray32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getUint32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getFloat32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedFloat32ArrayMemory0 = null;
    cachedInt16ArrayMemory0 = null;
    cachedInt32ArrayMemory0 = null;
    cachedUint16ArrayMemory0 = null;
    cachedUint32ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (!module.ok) {
            throw new Error(`failed to fetch Wasm: ${module.status} ${module.statusText} fetching '${module.url}'`);
        }

        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('soundkit_flac_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
