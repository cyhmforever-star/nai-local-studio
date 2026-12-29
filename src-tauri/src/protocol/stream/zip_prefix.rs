use super::super::{
    decode_zip_response, protocol, read_zip_png, MAX_FRAME, MAX_IMAGES, MAX_RESPONSE,
};
use crate::StudioResult;
use std::io::Cursor;
use zip::{read::read_zipfile_from_stream, ZipArchive};

const LOCAL: &[u8; 4] = b"PK\x03\x04";
const CENTRAL: &[u8; 4] = b"PK\x01\x02";

/// Called only after an HTTP body read failed. Prefer the normal decoder if the
/// directory arrived; never bypass an entry error by retrying with local headers.
pub(super) fn decode_interrupted_zip(raw: &[u8]) -> StudioResult<Vec<Vec<u8>>> {
    if raw.len() > MAX_RESPONSE {
        return Err(protocol("Oversized ZIP response"));
    }
    if ZipArchive::new(Cursor::new(raw)).is_ok() {
        return decode_zip_response(raw);
    }

    let mut images = Vec::new();
    visit_pngs(raw, MAX_FRAME, MAX_FRAME, |_, bytes| images.push(bytes))?;
    Ok(images)
}

/// Read only a contiguous prefix of complete, verified local entries. The
/// retouch worker also needs each name to identify cutouts independent of order.
pub(super) fn visit_pngs(
    mut rest: &[u8],
    max_entry: usize,
    max_output: usize,
    mut receive: impl FnMut(&str, Vec<u8>),
) -> StudioResult<()> {
    let mut count = 0;
    let mut remaining = MAX_RESPONSE;
    loop {
        if rest.starts_with(CENTRAL) || LOCAL.starts_with(rest) || CENTRAL.starts_with(rest) {
            break;
        }
        if !rest.starts_with(LOCAL) {
            return Err(protocol("Invalid generation ZIP local header"));
        }
        let Some(header) = rest.first_chunk::<30>() else {
            break;
        };
        let flags = u16::from_le_bytes([header[6], header[7]]);
        if flags & 1 != 0 {
            return Err(protocol("Encrypted generation ZIP entry"));
        }
        // Without the directory, an entry using a data descriptor need not
        // declare its size or CRC up front. Do not scan for signatures in data.
        if flags & 8 != 0 {
            break;
        }
        let name_len = u16::from_le_bytes([header[26], header[27]]) as usize;
        let extra_len = u16::from_le_bytes([header[28], header[29]]) as usize;
        let Some(available) = rest.len().checked_sub(30 + name_len + extra_len) else {
            break;
        };
        let mut entry = read_zipfile_from_stream(&mut rest)
            .ok()
            .flatten()
            .ok_or_else(|| protocol("Invalid generation ZIP local entry"))?;
        let is_png = entry.is_file() && entry.name().to_ascii_lowercase().ends_with(".png");
        let limit = remaining.min(max_entry);
        if entry.compressed_size() > MAX_RESPONSE as u64
            || (is_png && (count >= MAX_IMAGES || entry.size() > limit as u64))
        {
            return Err(protocol("Too many or oversized images in ZIP"));
        }
        if entry.compressed_size() > available as u64 {
            break;
        }
        if is_png {
            let image = read_zip_png(&mut entry, limit, max_output)?;
            remaining -= image.len();
            count += 1;
            receive(entry.name(), image);
        }
        // The streaming ZipFile's Drop drains any unread compressed bytes.
    }
    Ok(())
}
