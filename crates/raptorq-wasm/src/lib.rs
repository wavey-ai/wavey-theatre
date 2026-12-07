use js_sys::Uint8Array;
use raptorq::{EncodingPacket, ObjectTransmissionInformation, PayloadId, SourceBlockDecoder};
use wasm_bindgen::prelude::*;

/// Minimal RFC 6330 RaptorQ single-source-block object decoder compiled to WASM.
/// Used by Wavey Theatre's WebRTC Unreliable DataChannel (`WRQ1`) transport to
/// reconstruct 4K fMP4 video/audio parts in 0 extra RTTs from any K source+repair symbols.
#[wasm_bindgen]
pub struct WasmRaptorQObjectDecoder {
    decoder: SourceBlockDecoder,
    transfer_len: usize,
    decoded: bool,
}

#[wasm_bindgen]
impl WasmRaptorQObjectDecoder {
    #[wasm_bindgen(constructor)]
    pub fn new(transfer_len: u32, symbol_size: u16) -> Result<WasmRaptorQObjectDecoder, JsValue> {
        let transfer_len_usize = transfer_len as usize;
        if transfer_len_usize == 0 || symbol_size == 0 {
            return Err(JsValue::from_str("transfer_len and symbol_size must be > 0"));
        }
        let config = ObjectTransmissionInformation::new(
            u64::from(transfer_len),
            symbol_size,
            1,
            1,
            8,
        );
        let decoder = SourceBlockDecoder::new(
            0,
            &config,
            u64::from(transfer_len),
        );
        Ok(Self {
            decoder,
            transfer_len: transfer_len_usize,
            decoded: false,
        })
    }

    /// Feeds one RaptorQ symbol (source `esi < K` or repair `esi >= K`) in any order.
    /// Returns the exact reconstructed `Uint8Array` as soon as the block solves, else `undefined`.
    #[wasm_bindgen(js_name = addSymbol)]
    pub fn add_symbol(&mut self, esi: u32, symbol: &[u8]) -> Option<Uint8Array> {
        if self.decoded {
            return None;
        }
        let pkt = EncodingPacket::new(PayloadId::new(0, esi), symbol.to_vec());
        if let Some(mut out) = self.decoder.decode(std::iter::once(pkt)) {
            out.truncate(self.transfer_len);
            self.decoded = true;
            return Some(Uint8Array::from(out.as_slice()));
        }
        None
    }
}

/// Fast single-call batch RFC 6330 RaptorQ single-source-block decoder.
/// Takes all collected `esis` and a tightly packed `flat_symbols` buffer of length `esis.len() * symbol_size`
/// (each symbol zero-padded to `symbol_size`), avoiding per-symbol JS<->WASM boundary crossings.
#[wasm_bindgen(js_name = decodeObject)]
pub fn decode_object(
    transfer_len: u32,
    symbol_size: u16,
    esis: &[u32],
    flat_symbols: &[u8],
) -> Option<Uint8Array> {
    let transfer_len_usize = transfer_len as usize;
    let sym_size = symbol_size as usize;
    if transfer_len_usize == 0 || sym_size == 0 || esis.is_empty() {
        return None;
    }
    let expected = esis.len().checked_mul(sym_size)?;
    if flat_symbols.len() < expected {
        return None;
    }
    let config = ObjectTransmissionInformation::new(
        u64::from(transfer_len),
        symbol_size,
        1,
        1,
        8,
    );
    let mut decoder = SourceBlockDecoder::new(0, &config, u64::from(transfer_len));
    let packets = esis.iter().enumerate().map(|(i, &esi)| {
        let start = i * sym_size;
        EncodingPacket::new(
            PayloadId::new(0, esi),
            flat_symbols[start..start + sym_size].to_vec(),
        )
    });
    if let Some(mut out) = decoder.decode(packets) {
        out.truncate(transfer_len_usize);
        return Some(Uint8Array::from(out.as_slice()));
    }
    None
}
