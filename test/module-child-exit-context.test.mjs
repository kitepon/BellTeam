import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import test from 'node:test'
import {observeModuleChild,reportModuleChildExit} from '../src/module-child-restart.mjs'

const child=()=>Object.assign(new EventEmitter(),{stdout:Object.assign(new EventEmitter(),{closed:false,resume(){}}),
 stderr:Object.assign(new EventEmitter(),{closed:false,resume(){}})})

test('the console exit line also says who ended the child: the signal this parent sent, and the uptime',async()=>{
 const rows=[],original=console.error
 console.error=line=>{rows.push(JSON.parse(line))}
 try{
  const c=child(),read=observeModuleChild(c)
  reportModuleChildExit('usage',{code:null,signal:'SIGTERM'},read(),()=>{})
  reportModuleChildExit('usage',{code:null,signal:'SIGKILL'},read(),()=>{},{parentSignal:'SIGKILL',uptimeMs:1234})
  reportModuleChildExit('usage',{code:0,signal:null},read(),()=>{},{parentSignal:'bogus',uptimeMs:-5})
 }finally{console.error=original}
 assert.deepEqual(rows.map(row=>[row.parentSignal,row.uptimeMs]),[[null,null],['SIGKILL',1234],[null,null]])
 assert.ok(rows.every(row=>row.code==='MODULE_CHILD_EXITED'))
})
