import net from 'node:net'
import { createHash, createHmac, pbkdf2Sync, publicEncrypt, randomBytes, constants as cryptoConstants } from 'node:crypto'

const DEFAULT_TIMEOUT = 15_000
const QUERY_TIMEOUT = 30_000

function timeoutError(label) {
  const error = new Error(`${label}超时（${Math.round(QUERY_TIMEOUT / 1000)} 秒）`)
  error.code = 'DB_TIMEOUT'
  return error
}

function connectSocket(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(Object.assign(new Error(`连接数据库超时（${host}:${port}）`), { code: 'DB_TIMEOUT' }))
    }, timeoutMs)
    const onError = error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      reject(error)
    }
    socket.once('error', onError)
    socket.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener('error', onError)
      resolve(socket)
    })
  })
}

function stripTrailingZeros(buffer) {
  let end = buffer.length
  while (end > 0 && buffer[end - 1] === 0) end -= 1
  return buffer.subarray(0, end)
}

// ---------------------------------------------------------------------------
// PostgreSQL / Kingbase (wire protocol v3, simple query protocol)
// ---------------------------------------------------------------------------

function pgErrorFromPayload(payload) {
  const fields = {}
  let pos = 0
  while (pos < payload.length && payload[pos] !== 0) {
    const code = String.fromCharCode(payload[pos++])
    const end = payload.indexOf(0, pos)
    if (end < 0) break
    fields[code] = payload.subarray(pos, end).toString('utf8')
    pos = end + 1
  }
  const error = new Error(fields.M || fields.S || '数据库返回错误')
  error.code = fields.C || 'DB_ERROR'
  error.detail = fields.D || ''
  return error
}

function createPgReader(socket) {
  let buffer = Buffer.alloc(0)
  const queue = []
  const waiters = []
  let failure = null

  const fail = error => {
    if (failure) return
    failure = error instanceof Error ? error : new Error(String(error || '数据库连接已关闭'))
    while (waiters.length > 0) waiters.shift().reject(failure)
  }
  socket.on('error', fail)
  socket.on('close', () => fail(new Error('数据库连接已关闭')))
  socket.on('data', chunk => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    while (buffer.length >= 5) {
      const type = String.fromCharCode(buffer[0])
      const length = buffer.readInt32BE(1)
      if (length < 4 || length > 64 * 1024 * 1024) {
        fail(new Error('数据库返回了无法识别的协议数据。'))
        socket.destroy()
        return
      }
      if (buffer.length < 1 + length) break
      const payload = Buffer.from(buffer.subarray(5, 1 + length))
      buffer = buffer.subarray(1 + length)
      const message = { type, payload }
      if (waiters.length > 0) waiters.shift().resolve(message)
      else queue.push(message)
    }
  })

  function next(waitMs = QUERY_TIMEOUT) {
    if (queue.length > 0) return Promise.resolve(queue.shift())
    if (failure) return Promise.reject(failure)
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: message => { clearTimeout(timer); resolve(message) },
        reject: error => { clearTimeout(timer); reject(error) },
      }
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        reject(timeoutError('等待数据库响应'))
      }, waitMs)
      waiters.push(waiter)
    })
  }
  return { next, fail }
}

function parsePgRowDescription(payload) {
  const count = payload.readInt16BE(0)
  const columns = []
  let pos = 2
  for (let index = 0; index < count; index += 1) {
    const end = payload.indexOf(0, pos)
    if (end < 0) break
    columns.push(payload.subarray(pos, end).toString('utf8'))
    pos = end + 1 + 18
  }
  return columns
}

function parsePgDataRow(payload) {
  const count = payload.readInt16BE(0)
  const row = []
  let pos = 2
  for (let index = 0; index < count; index += 1) {
    const length = payload.readInt32BE(pos)
    pos += 4
    if (length < 0) row.push(null)
    else {
      row.push(payload.subarray(pos, pos + length).toString('utf8'))
      pos += length
    }
  }
  return row
}

export class PgClient {
  constructor(config, options = {}) {
    this.config = config
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT
    this.socket = null
    this.reader = null
    this.queryChain = Promise.resolve()
  }

  writeMessage(type, payload) {
    const header = Buffer.alloc(5)
    header.write(type, 0, 'ascii')
    header.writeInt32BE(payload.length + 4, 1)
    this.socket.write(Buffer.concat([header, payload]))
  }

  async connect() {
    this.socket = await connectSocket(this.config.host, this.config.port, this.timeoutMs)
    this.reader = createPgReader(this.socket)
    const startup = Buffer.from(`user\0${this.config.user}\0database\0${this.config.database}\0client_encoding\0UTF8\0\0`, 'utf8')
    const packet = Buffer.alloc(4 + 4 + startup.length)
    packet.writeInt32BE(8 + startup.length, 0)
    packet.writeInt32BE(196608, 4)
    startup.copy(packet, 8)
    this.socket.write(packet)
    await this.authenticate()
  }

  async authenticate() {
    let scram = null
    while (true) {
      const message = await this.reader.next(this.timeoutMs)
      if (message.type === 'E') throw pgErrorFromPayload(message.payload)
      if (message.type === 'Z') return
      if (message.type !== 'R') continue
      const code = message.payload.readInt32BE(0)
      if (code === 0) continue
      if (code === 3) {
        this.writeMessage('p', Buffer.from(`${this.config.password || ''}\0`, 'utf8'))
        continue
      }
      if (code === 5) {
        const salt = message.payload.subarray(4, 8)
        const inner = createHash('md5').update(`${this.config.password || ''}${this.config.user || ''}`).digest('hex')
        const outer = createHash('md5').update(Buffer.concat([Buffer.from(inner, 'ascii'), salt])).digest('hex')
        this.writeMessage('p', Buffer.from(`md5${outer}\0`, 'utf8'))
        continue
      }
      if (code === 10) {
        const mechanisms = message.payload.subarray(4).toString('utf8').split('\0').filter(Boolean)
        if (!mechanisms.includes('SCRAM-SHA-256')) {
          throw new Error(`数据库要求不支持的认证方式：${mechanisms.join(', ') || '未知'}`)
        }
        const nonce = randomBytes(18).toString('base64')
        const clientFirstBare = `n=,r=${nonce}`
        const clientFirst = `n,,${clientFirstBare}`
        const mechanism = Buffer.from('SCRAM-SHA-256\0', 'utf8')
        const length = Buffer.alloc(4)
        length.writeInt32BE(Buffer.byteLength(clientFirst, 'utf8'))
        this.writeMessage('p', Buffer.concat([mechanism, length, Buffer.from(clientFirst, 'utf8')]))
        scram = { nonce, clientFirstBare }
        continue
      }
      if (code === 11) {
        if (!scram) throw new Error('数据库返回了未预期的 SCRAM 认证步骤。')
        const serverFirst = message.payload.subarray(4).toString('utf8')
        const attrs = {}
        for (const part of serverFirst.split(',')) {
          const eq = part.indexOf('=')
          if (eq > 0) attrs[part.slice(0, eq)] = part.slice(eq + 1)
        }
        if (!attrs.r || !attrs.s || !attrs.i) throw new Error('数据库 SCRAM 认证参数不完整。')
        if (!attrs.r.startsWith(scram.nonce)) throw new Error('数据库 SCRAM nonce 不匹配。')
        const salt = Buffer.from(attrs.s, 'base64')
        const iterations = Number(attrs.i)
        const salted = pbkdf2Sync(String(this.config.password || ''), salt, iterations, 32, 'sha256')
        const clientKey = createHmac('sha256', salted).update('Client Key').digest()
        const storedKey = createHash('sha256').update(clientKey).digest()
        const clientFinalWithoutProof = `c=biws,r=${attrs.r}`
        const authMessage = `${scram.clientFirstBare},${serverFirst},${clientFinalWithoutProof}`
        const signature = createHmac('sha256', storedKey).update(authMessage).digest()
        const proof = Buffer.alloc(clientKey.length)
        for (let index = 0; index < clientKey.length; index += 1) proof[index] = clientKey[index] ^ signature[index]
        this.writeMessage('p', Buffer.from(`${clientFinalWithoutProof},p=${proof.toString('base64')}`, 'utf8'))
        continue
      }
      if (code === 12) continue
      throw new Error(`数据库要求不支持的认证方式（code ${code}）。`)
    }
  }

  query(sql, timeoutMs = QUERY_TIMEOUT) {
    const run = this.queryChain.then(() => this.runQuery(sql, timeoutMs))
    this.queryChain = run.then(() => undefined, () => undefined)
    return run
  }

  async runQuery(sql, timeoutMs) {
    this.writeMessage('Q', Buffer.from(String(sql).endsWith('\0') ? String(sql) : `${sql}\0`, 'utf8'))
    let columns = []
    const rows = []
    let error = null
    while (true) {
      const message = await this.reader.next(timeoutMs)
      if (message.type === 'T') columns = parsePgRowDescription(message.payload)
      else if (message.type === 'D') rows.push(parsePgDataRow(message.payload))
      else if (message.type === 'E') {
        if (!error) error = pgErrorFromPayload(message.payload)
      } else if (message.type === 'Z') break
    }
    if (error) throw error
    return { columns, rows }
  }

  async close() {
    try {
      if (this.socket && !this.socket.destroyed) {
        this.writeMessage('X', Buffer.alloc(0))
        this.socket.end()
      }
    } catch {}
  }
}

// ---------------------------------------------------------------------------
// MySQL (protocol 41, text resultset)
// ---------------------------------------------------------------------------

function mysqlErrorFromPayload(payload) {
  const code = payload.length >= 3 ? payload.readUInt16LE(1) : 0
  let pos = 3
  if (payload[3] === 0x23) pos = 9
  const message = payload.subarray(pos).toString('utf8') || '数据库返回错误'
  const error = new Error(`数据库错误${code ? `（${code}）` : ''}：${message}`)
  error.code = 'DB_ERROR'
  error.errno = code
  return error
}

function parseLenEncInt(buffer, pos) {
  const first = buffer[pos]
  if (first === undefined) return { value: -1, next: pos }
  if (first < 0xfb) return { value: first, next: pos + 1 }
  if (first === 0xfc) return { value: buffer.readUInt16LE(pos + 1), next: pos + 3 }
  if (first === 0xfd) return { value: buffer.readUIntLE(pos + 1, 3), next: pos + 4 }
  if (first === 0xfe) return { value: Number(buffer.readBigUInt64LE(pos + 1)), next: pos + 9 }
  return { value: -1, next: pos + 1 }
}

function readLenEncString(buffer, pos) {
  const first = buffer[pos]
  if (first === 0xfb) return { value: null, next: pos + 1 }
  const parsed = parseLenEncInt(buffer, pos)
  if (parsed.value < 0 || parsed.next + parsed.value > buffer.length) return { value: '', next: buffer.length }
  return {
    value: buffer.subarray(parsed.next, parsed.next + parsed.value).toString('utf8'),
    next: parsed.next + parsed.value,
  }
}

function createMysqlReader(socket) {
  let buffer = Buffer.alloc(0)
  const queue = []
  const waiters = []
  let failure = null
  const fail = error => {
    if (failure) return
    failure = error instanceof Error ? error : new Error(String(error || '数据库连接已关闭'))
    while (waiters.length > 0) waiters.shift().reject(failure)
  }
  socket.on('error', fail)
  socket.on('close', () => fail(new Error('数据库连接已关闭')))
  socket.on('data', chunk => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    while (buffer.length >= 4) {
      const length = buffer.readUIntLE(0, 3)
      const seq = buffer[3]
      if (buffer.length < 4 + length) break
      const payload = Buffer.from(buffer.subarray(4, 4 + length))
      buffer = buffer.subarray(4 + length)
      const packet = { payload, seq }
      if (waiters.length > 0) waiters.shift().resolve(packet)
      else queue.push(packet)
    }
  })
  function next(waitMs = QUERY_TIMEOUT) {
    if (queue.length > 0) return Promise.resolve(queue.shift())
    if (failure) return Promise.reject(failure)
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: packet => { clearTimeout(timer); resolve(packet) },
        reject: error => { clearTimeout(timer); reject(error) },
      }
      const timer = setTimeout(() => {
        const index = waiters.indexOf(waiter)
        if (index >= 0) waiters.splice(index, 1)
        reject(timeoutError('等待数据库响应'))
      }, waitMs)
      waiters.push(waiter)
    })
  }
  return { next }
}

function sha1(buffer) {
  return createHash('sha1').update(buffer).digest()
}
function sha256(buffer) {
  return createHash('sha256').update(buffer).digest()
}

function mysqlNativeScramble(password, seed) {
  if (!password) return Buffer.alloc(0)
  const stage1 = sha1(Buffer.from(password, 'utf8'))
  const stage2 = sha1(stage1)
  const mixed = sha1(Buffer.concat([seed, stage2]))
  const result = Buffer.alloc(stage1.length)
  for (let index = 0; index < stage1.length; index += 1) result[index] = stage1[index] ^ mixed[index]
  return result
}

function cachingSha2Scramble(password, seed) {
  if (!password) return Buffer.alloc(0)
  const stage1 = sha256(Buffer.from(password, 'utf8'))
  const stage2 = sha256(stage1)
  const mixed = sha256(Buffer.concat([stage2, seed]))
  const result = Buffer.alloc(stage1.length)
  for (let index = 0; index < stage1.length; index += 1) result[index] = stage1[index] ^ mixed[index]
  return result
}

function mysqlScramble(plugin, password, seed) {
  if (plugin === 'caching_sha2_password') return cachingSha2Scramble(password, seed)
  return mysqlNativeScramble(password, seed)
}

function parseMysqlHandshake(payload) {
  let pos = 1
  const versionEnd = payload.indexOf(0, pos)
  const serverVersion = payload.subarray(pos, versionEnd < 0 ? payload.length : versionEnd).toString('utf8')
  pos = (versionEnd < 0 ? payload.length : versionEnd) + 1
  pos += 4
  const auth1 = payload.subarray(pos, pos + 8)
  pos += 8
  pos += 1
  const capLow = payload.readUInt16LE(pos)
  pos += 2
  let capHigh = 0
  let authLen = 0
  let auth2 = Buffer.alloc(0)
  let plugin = ''
  if (pos + 2 <= payload.length) {
    pos += 1 + 2
    if (pos + 2 <= payload.length) {
      capHigh = payload.readUInt16LE(pos)
      pos += 2
    }
    if (pos < payload.length) {
      authLen = payload[pos] || 21
      pos += 1
      pos += 10
      const partLen = Math.max(13, authLen - 8)
      auth2 = payload.subarray(pos, Math.min(payload.length, pos + partLen))
      pos += partLen
      if (pos < payload.length) {
        const end = payload.indexOf(0, pos)
        plugin = payload.subarray(pos, end < 0 ? payload.length : end).toString('utf8')
      }
    }
  }
  return {
    serverVersion,
    capabilities: capLow | (capHigh << 16),
    seed: stripTrailingZeros(Buffer.concat([auth1, auth2])).subarray(0, 20),
    plugin: plugin || 'mysql_native_password',
  }
}

function parseMysqlColumnName(payload) {
  let pos = 0
  let name = ''
  for (let index = 0; index < 6; index += 1) {
    const parsed = readLenEncString(payload, pos)
    if (index === 4) name = parsed.value || ''
    pos = parsed.next
  }
  return name
}

export class MysqlClient {
  constructor(config, options = {}) {
    this.config = config
    this.timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT
    this.socket = null
    this.reader = null
    this.seq = 0
    this.queryChain = Promise.resolve()
  }

  sendPacket(payload) {
    const packet = Buffer.alloc(4 + payload.length)
    packet.writeUIntLE(payload.length, 0, 3)
    packet[3] = this.seq & 0xff
    payload.copy(packet, 4)
    this.seq = (this.seq + 1) & 0xff
    this.socket.write(packet)
  }

  async nextPacket(timeoutMs = QUERY_TIMEOUT) {
    const packet = await this.reader.next(timeoutMs)
    this.seq = (packet.seq + 1) & 0xff
    return packet
  }

  async connect() {
    this.socket = await connectSocket(this.config.host, this.config.port, this.timeoutMs)
    this.reader = createMysqlReader(this.socket)
    const handshakePacket = await this.nextPacket(this.timeoutMs)
    const handshake = parseMysqlHandshake(handshakePacket.payload)
    this.serverVersion = handshake.serverVersion
    let seed = handshake.seed
    let plugin = handshake.plugin
    this.seq = (handshakePacket.seq + 1) & 0xff

    const database = String(this.config.database || '')
    const capabilities = 0x00000001 | 0x00000004 | (database ? 0x00000008 : 0)
      | 0x00000200 | 0x00002000 | 0x00008000 | 0x00020000 | 0x00080000
    const head = Buffer.alloc(4 + 4 + 1 + 23)
    head.writeUInt32LE(capabilities >>> 0, 0)
    head.writeUInt32LE(0x01000000, 4)
    head[8] = 45
    const authResponse = mysqlScramble(plugin, String(this.config.password || ''), seed)
    const parts = [head, Buffer.from(`${this.config.user || ''}\0`, 'utf8'), Buffer.from([authResponse.length]), authResponse]
    if (database) parts.push(Buffer.from(`${database}\0`, 'utf8'))
    parts.push(Buffer.from(`${plugin}\0`, 'utf8'))
    this.sendPacket(Buffer.concat(parts))

    while (true) {
      const packet = await this.nextPacket(this.timeoutMs)
      const payload = packet.payload
      const first = payload[0]
      if (first === 0x00) return
      if (first === 0xff) throw mysqlErrorFromPayload(payload)
      if (first === 0xfe && payload.length > 1) {
        let pos = 1
        const end = payload.indexOf(0, pos)
        plugin = payload.subarray(pos, end < 0 ? payload.length : end).toString('utf8')
        pos = (end < 0 ? payload.length : end) + 1
        seed = stripTrailingZeros(payload.subarray(pos)).subarray(0, 20)
        this.sendPacket(mysqlScramble(plugin, String(this.config.password || ''), seed))
        continue
      }
      if (first === 0x01) {
        const marker = payload[1]
        if (marker === 0x03) continue
        if (marker === 0x04) {
          // Full caching_sha2 auth needs the server's RSA public key.
          this.sendPacket(Buffer.from([0x02]))
          const keyPacket = await this.nextPacket(this.timeoutMs)
          let keyPayload = keyPacket.payload
          if (keyPayload[0] === 0xff) throw mysqlErrorFromPayload(keyPayload)
          if (keyPayload[0] === 0x01) keyPayload = keyPayload.subarray(1)
          const pem = stripTrailingZeros(keyPayload).toString('utf8')
          const password = Buffer.from(`${this.config.password || ''}\0`, 'utf8')
          const scrambled = Buffer.alloc(password.length)
          for (let index = 0; index < password.length; index += 1) {
            scrambled[index] = password[index] ^ seed[index % seed.length]
          }
          const encrypted = publicEncrypt({ key: pem, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING }, scrambled)
          this.sendPacket(encrypted)
          continue
        }
        throw new Error('数据库要求不支持的 MySQL 认证扩展。')
      }
      throw new Error('数据库返回了无法识别的认证响应。')
    }
  }

  query(sql, timeoutMs = QUERY_TIMEOUT) {
    const run = this.queryChain.then(() => this.runQuery(sql, timeoutMs))
    this.queryChain = run.then(() => undefined, () => undefined)
    return run
  }

  async runQuery(sql, timeoutMs) {
    this.seq = 0
    this.sendPacket(Buffer.concat([Buffer.from([0x03]), Buffer.from(String(sql), 'utf8')]))
    let packet = await this.nextPacket(timeoutMs)
    if (packet.payload[0] === 0x00) return { columns: [], rows: [] }
    if (packet.payload[0] === 0xff) throw mysqlErrorFromPayload(packet.payload)
    const columnCount = parseLenEncInt(packet.payload, 0).value
    if (columnCount < 0) throw new Error('数据库返回了无法解析的结果集。')
    const columns = []
    for (let index = 0; index < columnCount; index += 1) {
      packet = await this.nextPacket(timeoutMs)
      if (packet.payload[0] === 0xff) throw mysqlErrorFromPayload(packet.payload)
      columns.push(parseMysqlColumnName(packet.payload))
    }
    const isEof = payload => payload[0] === 0xfe && payload.length < 9
    // EOF after column definitions.
    packet = await this.nextPacket(timeoutMs)
    if (packet.payload[0] === 0xff) throw mysqlErrorFromPayload(packet.payload)
    const rows = []
    let pending = isEof(packet.payload) ? null : packet
    if (pending) rows.push(parseMysqlRow(pending.payload, columnCount))
    while (true) {
      packet = await this.nextPacket(timeoutMs)
      if (packet.payload[0] === 0xff) throw mysqlErrorFromPayload(packet.payload)
      if (isEof(packet.payload)) break
      rows.push(parseMysqlRow(packet.payload, columnCount))
    }
    return { columns, rows }
  }

  async close() {
    try {
      if (this.socket && !this.socket.destroyed) {
        this.sendPacket(Buffer.from([0x01]))
        this.socket.end()
      }
    } catch {}
  }
}

function parseMysqlRow(payload, columnCount) {
  let pos = 0
  const row = []
  for (let index = 0; index < columnCount; index += 1) {
    const byte = payload[pos]
    if (byte === 0xfb) {
      row.push(null)
      pos += 1
      continue
    }
    const parsed = readLenEncString(payload, pos)
    row.push(parsed.value)
    pos = parsed.next
  }
  return row
}
