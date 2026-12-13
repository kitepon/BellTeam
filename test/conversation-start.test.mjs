import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
const execute = promisify(execFile)
test('fixed C keeps its own kernel locks, rejects a second writer, clears env and releases on OS close', async t => {
  const root=await mkdtemp(join(tmpdir(),'conversation-c-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const privateRoot=join(root,'private'), stateRoot=join(root,'state'), app=join(root,'app')
  await mkdir(privateRoot,{mode:0o750});await mkdir(stateRoot);await mkdir(join(app,'src'),{recursive:true})
  await writeFile(join(app,'src/conversation-entry.mjs'),`
import assert from 'node:assert/strict'
import {fstatSync,readFileSync} from 'node:fs'
assert.ok(fstatSync(4).isDirectory());assert.ok(fstatSync(5).isFile())
assert.match(readFileSync('/proc/self/fdinfo/4','utf8'),/FLOCK.*ADVISORY.*READ/)
assert.match(readFileSync('/proc/self/fdinfo/5','utf8'),/FLOCK.*ADVISORY.*WRITE/)
assert.equal(process.env.LEAK,undefined);assert.equal(process.env.NODE_OPTIONS,undefined)
process.send({ready:true,bytes:Buffer.from([1,2,3])})
process.on('disconnect',()=>{})
process.on('message',()=>process.disconnect())
`)
  const binary=join(root,'entry'),uid=process.getuid()
  await execute('cc',['-O2','-Wall','-Wextra','-Werror',`-DSERVER_UID=${uid}`,`-DROOT_UID=${uid}`,
    `-DPRIVATE_ROOT="${privateRoot}"`,`-DSTATE_ROOT="${stateRoot}"`,`-DBUILTIN_ROOT="${app}"`,
    `-DNODE_BINARY="${process.execPath}"`,new URL('../scripts/conversation-start.c',import.meta.url).pathname,'-o',binary])
  const children=[]
  // A child that exits before its first message must fail the test at once (once(child,'message') alone waits forever: the 120 s timeout of CI run 49099273457).
  const message = child => { const text = []; child.stderr.on('data', d => text.push(d)); return Promise.race([once(child,'message').then(([m])=>m), once(child,'close').then(([code,signal])=>{ throw new Error(`exited before its first message: code=${code} signal=${signal} stderr=${Buffer.concat(text)}`) })]) }
  t.after(async()=>{for(const child of children){if(child.exitCode===null&&child.signalCode===null){const done=once(child,'close');child.kill('SIGKILL');await done}}})
  const start=(arg='builtin')=>{const child=spawn(binary,[arg],{env:{LEAK:'do-not-inherit'},serialization:'advanced',stdio:['ignore','ignore','pipe','ipc']});children.push(child);return child}
  // The C refuses (126) a caller with supplementary groups. A bare runner user (adm, docker, ...) has them and cannot drop them without root, so there the test proves the refusal; the lock flow runs for a caller without them (Body container, dev seat).
  if (process.getgroups().some(group => group !== uid)) {
    const refused = start(), text = []; refused.stderr.on('data', d => text.push(d))
    assert.equal((await once(refused,'close'))[0],126)
    assert.match(Buffer.concat(text).toString(),/CONVERSATION_ADMISSION_FAILED/)
    return
  }
  const first=start();const firstEnded=once(first,'close')
  assert.deepEqual(await message(first),{ready:true,bytes:Buffer.from([1,2,3])})
  const second=start();assert.equal((await once(second,'close'))[0],126)
  const exclusive=await execute('python3',['-c',`import os,fcntl
fd=os.open(${JSON.stringify(privateRoot)},os.O_RDONLY)
try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
except BlockingIOError: print('blocked')
`])
  assert.equal(exclusive.stdout.trim(),'blocked')
  first.send({close:true});assert.deepEqual(await firstEnded,[0,null])
  const third=start();const thirdEnded=once(third,'close');await message(third);third.send({close:true});assert.deepEqual(await thirdEnded,[0,null])
  const invalid=start('../elsewhere');assert.equal((await once(invalid,'close'))[0],126)
})
