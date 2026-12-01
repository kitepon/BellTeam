# Test oracle: a one-connection OpenD stand-in that decodes with the official moomoo SDK's own crypto code (RsaCrypt, conn_mng padding), so the helper is checked
# against the SDK's contract and not against itself. usage: python opend-sdk-oracle.py KEYFILE PASSWORD  (prints the port, then one JSON line of what it saw)
import hashlib, json, socket, struct, sys
from Crypto.Cipher import AES
from moomoo.common.conn_mng import add_pkcs7_padding, remove_pkcs7_padding
from moomoo.common.sys_config import RsaCrypt, SysConfig

SysConfig.set_init_rsa_file(sys.argv[1])
KEY, IV = b'0123456789abcdef', b'fedcba9876543210'
srv = socket.socket(); srv.bind(('127.0.0.1', 0)); srv.listen(1)
print(srv.getsockname()[1], flush=True)
conn, _ = srv.accept()

def read():
    head = b''
    while len(head) < 44: head += conn.recv(44 - len(head))
    proto, fmt, ver, serial, length = struct.unpack('<IBBII', head[2:16])
    body = b''
    while len(body) < length: body += conn.recv(length - len(body))
    return proto, serial, head[16:36], body

def send(proto, serial, obj, seal):
    plain = json.dumps(obj).encode()
    wire = seal(plain)
    conn.sendall(b'FT' + struct.pack('<IBBII', proto, 1, 0, serial, len(wire)) + hashlib.sha1(plain).digest() + b'\0' * 8 + wire)

seen = {}
proto, serial, sha, body = read()
plain = RsaCrypt.decrypt(body)
assert hashlib.sha1(plain).digest() == sha
init = json.loads(plain)['c2s']; seen['init'] = {'packetEncAlgo': init['packetEncAlgo']}
send(proto, serial, {'retType': 0, 'errCode': 0, 's2c': {'serverVer': 1012, 'loginUserID': 1, 'connID': 7, 'connAESKey': KEY.decode(), 'keepAliveInterval': 10, 'aesCBCiv': IV.decode()}}, RsaCrypt.encrypt)
proto, serial, sha, body = read()
plain = remove_pkcs7_padding(AES.new(KEY, AES.MODE_CBC, iv=IV).decrypt(body))
assert hashlib.sha1(plain).digest() == sha
req = json.loads(plain)['c2s']; seen['unlock'] = {'proto': proto, 'unlock': req['unlock'], 'firm': req['securityFirm'], 'md5_ok': req['pwdMD5'] == hashlib.md5(sys.argv[2].encode()).hexdigest()}
ok = seen['unlock']['md5_ok']
send(proto, serial, {'retType': 0 if ok else -1, 'retMsg': '' if ok else 'wrong', 'errCode': 0 if ok else 4, 's2c': {}}, lambda p: AES.new(KEY, AES.MODE_CBC, iv=IV).encrypt(add_pkcs7_padding(p)))
print(json.dumps(seen), flush=True)
