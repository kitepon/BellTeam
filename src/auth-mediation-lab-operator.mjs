import { createServer } from 'node:net'
import { chmod, lstat, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const lineLimit = 8192
const badRequest = { outcome: 'error', error: 'Bad lab admin request.' }

function adminRequest(line) {
  const request = JSON.parse(line)
  if (!request || Object.keys(request).sort().join(',') !== 'args,op,verb'
    || request.op !== 'admin' || !request.args || typeof request.args !== 'object' || Array.isArray(request.args)) return null
  const { verb, args } = request
  if (verb === 'show' && Object.keys(args).length === 0) return { verb, args }
  if (verb === 'token.set' && Object.keys(args).join(',') === 'value' && typeof args.value === 'string' && args.value.trim()) return { verb, args }
  return null
}

export function createLabAuthOperator({ botId }, directory = '/run/bellteam-server') {
  const path = join(directory, 'auth-operator.sock')
  return {
    botId,
    async bind(handle) {
      const info = await lstat(directory)
      if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700)
        throw new Error('AUTH_LAB_OPERATOR_DIRECTORY_INVALID')

      const previous = await lstat(path).catch(error => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (previous) {
        if (!previous.isSocket() || previous.uid !== process.getuid()) throw new Error('AUTH_LAB_OPERATOR_PATH_OCCUPIED')
        await unlink(path)
      }

      const connections = new Set()
      const server = createServer(socket => {
        connections.add(socket)
        socket.on('close', () => connections.delete(socket))
        socket.on('error', () => socket.destroy())
        socket.setTimeout(5000, () => socket.destroy())
        socket.setEncoding('utf8')
        let buffer = ''
        const receive = async chunk => {
          buffer += chunk
          const end = buffer.indexOf('\n')
          if (end < 0 && buffer.length <= lineLimit) return
          socket.off('data', receive)
          socket.setTimeout(0)
          let result = badRequest
          try {
            const request = end >= 0 && end <= lineLimit && adminRequest(buffer.slice(0, end))
            if (request) result = await handle(request)
          } catch {}
          socket.end(JSON.stringify(result) + '\n')
        }
        socket.on('data', receive)
      })
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(path, () => { server.off('error', reject); resolve() })
      })
      const close = () => new Promise(resolve => {
        for (const socket of connections) socket.destroy()
        server.close(resolve)
      })
      try { await chmod(path, 0o600) }
      catch (error) { await close(); throw error }
      return close
    },
  }
}
