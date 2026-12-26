# Disposable Actions VM. Only report module-relative locations from the exception thread.
from pathlib import Path
import sys,os,time,struct
assert os.getenv('RUNNER_ENVIRONMENT')=='github-hosted'
root=Path(sys.argv[1])
for i in range(20):
    files=list(root.rglob('*.dmp'))
    if files:break
    time.sleep(.25)
print('Diagnostic dump count',len(files),flush=True)
for f in files:
    data=f.read_bytes()
    assert data[:4]==b'MDMP'
    def u(off):return struct.unpack_from('<I',data,off)[0]
    def q(off):return struct.unpack_from('<Q',data,off)[0]
    streams={u(p):u(p+8) for p in range(u(12),u(12)+12*u(8),12)}
    modules=[]
    m=streams[4]
    for pos in range(m+4,m+4+108*u(m),108):
        n=u(pos+20)
        name=Path(data[n+4:n+4+u(n)].decode('utf-16-le')).name
        modules.append((q(pos),q(pos)+u(pos+8),name))
    def desc(a):
        for start,end,name in modules:
            if start<=a<end:return name+'+'+hex(a-start)
        return None
    e=streams[6]
    print('Diagnostic fault',u(e+8),desc(q(e+24)))
    t=streams[3]
    for p in range(t+4,t+4+48*u(t),48):
        if u(p)!=u(e):continue
        stack=q(p+24)
        limit=stack+u(p+32)
        base=u(p+36)-stack
        context=u(e+164)
        print('Diagnostic IP',desc(q(context+248)))
        frame=q(context+160)
        for i in range(24):
            if not stack<=frame<=limit-16:break
            print('Diagnostic caller',i,desc(q(base+frame+8)))
            frame=q(base+frame)
        hits=[]
        for j in range(stack,min(limit-7,stack+4096),8):
            v=desc(q(base+j))
            if v and v.startswith(('open-skydive+','electron+')) and v not in hits:hits.append(v)
        print('Diagnostic stack offsets',' '.join(hits[:32]))
