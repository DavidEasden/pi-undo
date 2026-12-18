//! 只写、只解释本助手的双对象包：完整 blob + 一层 OFS_DELTA。
//! 不尝试解析任意多层 Git 差量；遇到陌生布局交回上层。
use flate2::{Compression, bufread::ZlibDecoder, write::ZlibEncoder};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{self, BufRead, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::OpenOptionsExt;
use tempfile::tempfile_in;

type Id = [u8; 20];
type Reader = BufReader<File>;
const CHUNK: usize = 32768;
const HEADER: &[u8] = b"PACK\0\0\0\x02\0\0\0\x02";

fn invalid() -> io::Error {
    io::Error::other("Git 流式对象校验失败")
}
fn ensure(ok: bool) -> io::Result<()> {
    if ok { Ok(()) } else { Err(invalid()) }
}
fn source(path: &str) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    ensure(file.metadata()?.is_file())?;
    Ok(file)
}
fn create(path: &str) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}
fn byte(r: &mut impl Read) -> io::Result<u8> {
    let mut b = [0];
    r.read_exact(&mut b)?;
    Ok(b[0])
}
fn varint(w: &mut impl Write, mut size: u64) -> io::Result<()> {
    while size >= 128 {
        w.write_all(&[size as u8 | 128])?;
        size >>= 7;
    }
    w.write_all(&[size as u8])
}
fn number(r: &mut impl Read) -> io::Result<u64> {
    let mut value = 0;
    for shift in (0..35).step_by(7) {
        let v = byte(r)?;
        value |= u64::from(v & 127) << shift;
        if v < 128 {
            return Ok(value);
        }
    }
    Err(invalid())
}
fn object_header(w: &mut impl Write, kind: u8, size: u64) -> io::Result<()> {
    w.write_all(&[(kind << 4) | (size as u8 & 15) | if size >= 16 { 128 } else { 0 }])?;
    if size >= 16 {
        varint(w, size >> 4)?;
    }
    Ok(())
}
fn length(r: &mut impl Read, kind: u8) -> io::Result<u64> {
    let part = byte(r)?;
    ensure((part >> 4) & 7 == kind)?;
    let hi = if part >= 128 { number(r)? } else { 0 };
    Ok(u64::from(part & 15) | (hi << 4))
}
fn offset(mut n: u64) -> Vec<u8> {
    let mut buf = vec![n as u8 & 127];
    while n >= 128 {
        n = (n >> 7) - 1;
        buf.push(n as u8 | 128);
    }
    buf.reverse();
    buf
}

struct Blob<R: BufRead> {
    data: ZlibDecoder<R>,
    size: u64,
}
fn blob_size(size: u64) -> io::Result<u64> {
    ensure((1..=u32::MAX as u64).contains(&size))?;
    Ok(size)
}
fn full_blob(mut r: Reader) -> io::Result<Blob<Reader>> {
    let size = blob_size(length(&mut r, 3)?)?;
    Ok(Blob {
        data: ZlibDecoder::new(r),
        size,
    })
}
fn original(path: &str) -> io::Result<Blob<Reader>> {
    let mut r = BufReader::new(source(path)?);
    if path.ends_with(".pack") {
        let mut header = [0; 12];
        r.read_exact(&mut header)?;
        ensure(&header == b"PACK\0\0\0\x02\0\0\0\x01")?;
        full_blob(r)
    } else {
        let mut data = ZlibDecoder::new(r);
        let mut header = Vec::new();
        loop {
            let b = byte(&mut data)?;
            if b == 0 {
                break;
            }
            ensure(header.len() < 24)?;
            header.push(b);
        }
        let text = std::str::from_utf8(&header).map_err(|_| invalid())?;
        let size = text
            .strip_prefix("blob ")
            .ok_or_else(invalid)?
            .parse::<u64>()
            .map_err(|_| invalid())?;
        ensure(text == format!("blob {size}"))?;
        Ok(Blob {
            data,
            size: blob_size(size)?,
        })
    }
}

// 内容边界只影响压缩率。每块独立做 SHA-256 匹配，最终必须从成品逐字节重建对象摘要。
fn chunks(
    mut blob: Blob<Reader>,
    mut consume: impl FnMut(&[u8], u32) -> io::Result<()>,
) -> io::Result<(Id, Reader)> {
    let mut id = Sha1::new();
    id.update(format!("blob {}\0", blob.size));
    let mut block = [0u8; CHUNK];
    let mut used = 0;
    let mut pos = 0u64;
    let mut reader = BufReader::with_capacity(256 * 1024, &mut blob.data);
    while pos < blob.size {
        let input = reader.fill_buf()?;
        ensure(!input.is_empty() && input.len() as u64 <= blob.size - pos)?;
        id.update(input);
        for &b in input {
            block[used] = b;
            used += 1;
            pos += 1;
            if used == CHUNK || (used >= 1024 && b == 0x71 && block[used - 2] & 31 == 0) {
                consume(&block[..used], (pos - used as u64) as u32)?;
                used = 0;
            }
        }
        let n = input.len();
        reader.consume(n);
    }
    if used > 0 {
        consume(&block[..used], (pos - used as u64) as u32)?;
    }
    ensure(reader.fill_buf()?.is_empty())?;
    Ok((id.finalize().into(), blob.data.into_inner()))
}

fn build(left: &str, right: &str, memory: u64) -> io::Result<String> {
    ensure((128..=4096).contains(&memory))?;
    let first = original(left)?;
    let second = original(right)?;
    let size = first.size;
    let mut pack = create("result.pack")?;
    pack.write_all(HEADER)?;
    object_header(&mut pack, 3, size)?;
    let mut base = ZlibEncoder::new(BufWriter::new(&mut pack), Compression::fast());
    // 限制哈希表容量；超过上限的块仍能作为字面数据写出，不会增加常驻索引。
    let max = (memory.min(512) * 1024 * 1024 / 4 / 96) as usize;
    let mut index = HashMap::<[u8; 32], u32>::new();
    let (a, _) = chunks(first, |block, pos| {
        if index.len() < max {
            index.entry(Sha256::digest(block).into()).or_insert(pos);
        }
        base.write_all(block)
    })?;
    base.finish()?.flush()?;
    let start = pack.stream_position()?;
    let mut spool = tempfile_in(".")?;
    let mut delta = ZlibEncoder::new(BufWriter::new(&mut spool), Compression::fast());
    varint(&mut delta, size)?;
    varint(&mut delta, second.size)?;
    let (b, _) = chunks(second, |block, _| {
        let key: [u8; 32] = Sha256::digest(block).into();
        if let Some(pos) = index.get(&key) {
            delta.write_all(&[0xbf])?;
            delta.write_all(&pos.to_le_bytes())?;
            delta.write_all(&(block.len() as u16).to_le_bytes())
        } else {
            for part in block.chunks(127) {
                delta.write_all(&[part.len() as u8])?;
                delta.write_all(part)?;
            }
            Ok(())
        }
    })?;
    let raw = delta.total_in();
    delta.finish()?.flush()?;
    object_header(&mut pack, 6, raw)?;
    pack.write_all(&offset(start - 12))?;
    spool.rewind()?;
    io::copy(&mut spool, &mut pack)?;
    let end = pack.stream_position()?;
    let (hash, idx) = index_bytes(&mut pack, a, b, start, end)?;
    pack.write_all(&hash)?;
    create("result.idx")?.write_all(&idx)?;
    Ok(hex::encode(hash))
}

fn index_bytes(pack: &mut File, a: Id, b: Id, start: u64, end: u64) -> io::Result<(Id, Vec<u8>)> {
    ensure(a != b && start > 12 && end > start)?;
    let mut hash = Sha1::new();
    pack.rewind()?;
    let mut crcs = [0u32; 2];
    let mut buf = [0; 65536];
    for (i, n) in [12, start - 12, end - start].into_iter().enumerate() {
        let mut crc = crc32fast::Hasher::new();
        let mut left = n;
        while left > 0 {
            let slice = &mut buf[..left.min(65536) as usize];
            pack.read_exact(slice)?;
            crc.update(slice);
            hash.update(&*slice);
            left -= slice.len() as u64;
        }
        if i > 0 {
            crcs[i - 1] = crc.finalize();
        }
    }
    let hash: Id = hash.finalize().into();
    // v2 索引的高位指向后置 64 位偏移表。本格式只有第二条记录可能需要大偏移。
    let extended = start >= 0x80000000;
    let pos = if extended { 0x80000000 } else { start as u32 };
    let mut rows = [(a, crcs[0], 12u32), (b, crcs[1], pos)];
    rows.sort_unstable();
    let mut idx = b"\xfftOc\0\0\0\x02".to_vec();
    for prefix in 0..=255 {
        let count = rows.iter().filter(|row| row.0[0] <= prefix).count();
        idx.extend((count as u32).to_be_bytes());
    }
    for (id, _, _) in rows {
        idx.extend(id);
    }
    for (_, crc, _) in rows {
        idx.extend(crc.to_be_bytes());
    }
    for (_, _, pos) in rows {
        idx.extend(pos.to_be_bytes());
    }
    if extended {
        idx.extend(start.to_be_bytes());
    }
    idx.extend(hash);
    idx.extend(Sha1::digest(&idx));
    Ok((hash, idx))
}

// 重新解析磁盘成品，不复用生成阶段的块表、指令或摘要。基础对象仅落到匿名临时文件。
fn decode(path: &str, requested: Option<&str>) -> io::Result<String> {
    let mut input = BufReader::new(source(path)?);
    let mut header = [0; 12];
    input.read_exact(&mut header)?;
    ensure(&header == HEADER)?;
    let blob = full_blob(input)?;
    let size = blob.size;
    let mut base = tempfile_in(".")?;
    let (a, mut r) = chunks(blob, |block, _| base.write_all(block))?;
    let start = r.stream_position()?;
    let raw = length(&mut r, 6)?;
    let distance = offset(start - 12);
    let mut ofs = vec![0; distance.len()];
    r.read_exact(&mut ofs)?;
    ensure(ofs == distance)?;
    let mut delta = BufReader::with_capacity(65536, ZlibDecoder::new(r));
    ensure(number(&mut delta)? == size)?;
    let target = blob_size(number(&mut delta)?)?;
    ensure(raw <= target * 2 + 32)?;
    let mut id = Sha1::new();
    id.update(format!("blob {target}\0"));
    let want_base = requested.is_some_and(|s| s == hex::encode(a));
    let mut result = if requested.is_some() {
        Some(BufWriter::new(create("blob")?))
    } else {
        None
    };
    let mut left = target;
    let mut buf = [0; CHUNK];
    while left > 0 {
        let cmd = byte(&mut delta)?;
        ensure(cmd != 0)?;
        // 旧版 Git 自行生成的双对象包也可能使用 OFS_DELTA，复制字段允许省略零字节。
        let copy = cmd & 128 != 0;
        let mut length = if copy {
            let mut fields = [0u8; 8];
            for (i, field) in fields[..7].iter_mut().enumerate() {
                if cmd & (1 << i) != 0 {
                    *field = byte(&mut delta)?;
                }
            }
            let pos = u32::from_le_bytes(fields[..4].try_into().unwrap()) as u64;
            let len = u32::from_le_bytes(fields[4..].try_into().unwrap());
            let n = if len == 0 { 65536 } else { len as u64 };
            ensure(pos + n <= size)?;
            base.seek(SeekFrom::Start(pos))?;
            n
        } else {
            cmd as u64
        };
        ensure(length <= left)?;
        left -= length;
        while length > 0 {
            let n = length.min(CHUNK as u64) as usize;
            if copy {
                base.read_exact(&mut buf[..n])?;
            } else {
                delta.read_exact(&mut buf[..n])?;
            }
            length -= n as u64;
            id.update(&buf[..n]);
            if !want_base && let Some(out) = &mut result {
                out.write_all(&buf[..n])?;
            }
        }
    }
    ensure(delta.fill_buf()?.is_empty() && delta.get_ref().total_out() == raw)?;
    let b: Id = id.finalize().into();
    let mut r = delta.into_inner().into_inner();
    let end = r.stream_position()?;
    let mut trailer = [0; 20];
    r.read_exact(&mut trailer)?;
    ensure(r.fill_buf()?.is_empty())?;
    let (hash, idx) = index_bytes(&mut r.into_inner(), a, b, start, end)?;
    ensure(trailer == hash)?;
    let mut disk = Vec::new();
    source(&format!(
        "{}.idx",
        path.strip_suffix(".pack").ok_or_else(invalid)?
    ))?
    .take(idx.len() as u64 + 1)
    .read_to_end(&mut disk)?;
    ensure(idx == disk)?;
    if let Some(mut out) = result {
        if want_base {
            base.rewind()?;
            io::copy(&mut base, &mut out)?;
        } else {
            ensure(requested == Some(hex::encode(b).as_str()))?;
        }
        out.flush()?;
    }
    Ok(hex::encode(hash))
}

#[cfg(target_os = "macos")]
fn unshared(path: &str) -> io::Result<bool> {
    use std::os::fd::AsRawFd;
    let file = source(path)?;
    let mut attrs = libc::attrlist {
        bitmapcount: libc::ATTR_BIT_MAP_COUNT,
        reserved: 0,
        commonattr: 0,
        volattr: 0,
        dirattr: 0,
        fileattr: 0,
        forkattr: libc::ATTR_CMNEXT_EXT_FLAGS,
    };
    let mut buf = [0u8; 12];
    let rc = unsafe {
        libc::fgetattrlist(
            file.as_raw_fd(),
            (&raw mut attrs).cast(),
            buf.as_mut_ptr().cast(),
            buf.len(),
            libc::FSOPT_ATTR_CMN_EXTENDED,
        )
    };
    // EF_MAY_SHARE_BLOCKS：无法确认私有块的文件也保留原样。
    Ok(rc == 0
        && u32::from_ne_bytes(buf[..4].try_into().unwrap()) == 12
        && u64::from_ne_bytes(buf[4..].try_into().unwrap()) & 1 == 0)
}

fn dispatch(args: &[String]) -> io::Result<String> {
    match args {
        [cmd, first, second, memory] if cmd == "build" => {
            build(first, second, memory.parse().map_err(|_| invalid())?)
        }
        [cmd, path] if cmd == "verify" => decode(path, None),
        [cmd, path, oid] if cmd == "extract" => decode(path, Some(oid)),
        [cmd, path, oid] if cmd == "full" => {
            let mut out = BufWriter::new(create("blob")?);
            let (id, _) = chunks(original(path)?, |block, _| out.write_all(block))?;
            out.flush()?;
            ensure(hex::encode(id) == *oid)?;
            Ok(oid.clone())
        }
        #[cfg(target_os = "macos")]
        [cmd, paths @ ..] if cmd == "unshared" => Ok(paths
            .iter()
            .map(|p| {
                if unshared(p).unwrap_or(false) {
                    '1'
                } else {
                    '0'
                }
            })
            .collect()),
        _ => Err(invalid()),
    }
}

pub(crate) fn run(args: impl Iterator<Item = String>) -> Result<(), String> {
    let reply = dispatch(&args.collect::<Vec<_>>()).map_err(|e| e.to_string())?;
    println!("{reply}");
    Ok(())
}
