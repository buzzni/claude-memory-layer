# errors, retries, session start exploration, compaction
import pickle,sys,collections,re,os,time,json
D=pickle.load(open(sys.argv[1],'rb'))
T0=time.mktime((2026,12,10,0,0,0,0,0,-1)); C=collections.Counter
seen=set(); err=C(); tot=C(); sig=collections.defaultdict(set); sign=C(); sigex={}
def nz(x):
    x=re.sub(r'\x1b\[[0-9;]*m','',x); x=re.sub(r'/[\w@.\-/]+','<p>',x); x=re.sub(r'[0-9a-f]{7,}','<h>',x); x=re.sub(r'\d+','N',x); return x.strip()[:110]
pre=[]; comp=[]; postc=[]
for f,ev in D:
    s=f.split('/subagents/')[0]; tm={}; main='/subagents/' not in f
    n=0; tok=0; t0=None; edit=False; calls=0; ids=set(); firstu=None
    for e in ev:
        t=e.get('t')
        if e['k']=='a':
            if e['id'] not in ids: ids.add(e['id']); calls+=1
            for i,nm,inp in e['tools']:
                tm[i]=(nm,inp)
                w=nm in('Edit','Write','MultiEdit') or (nm=='Bash' and re.search(r'(apply_patch|cat\s*>|sed -i|write_text|python3? - <<|tee )',str(inp.get('command',''))))
                if main and w and not edit and t0 and (t0>=T0): edit=True; pre.append((calls,n,tok/3.2,(t or t0)-t0))
        elif e['k']=='u' and t0 is None and not e['meta']: t0=t
        elif e['k']=='c' and (t or 0)>=T0:
            m=e['meta']; comp.append((m.get('trigger'),m.get('preTokens'),m.get('postTokens'),m.get('durationMs')))
        elif e['k']=='r' and e['id'] in tm:
            n+=1; tok+=e['n']
            if e['id'] in seen or (t or 0)<T0: continue
            seen.add(e['id']); nm,inp=tm[e['id']]; nm=nm if not nm.startswith('mcp__') else 'mcp'
            tot[nm]+=1
            if e['err']:
                err[nm]+=1; k=nm+' | '+nz(e['head']); sig[k].add(s); sign[k]+=1; sigex[k]=e['head'][:160]
print('tool results',sum(tot.values()),'errors',sum(err.values())); 
for k,v in err.most_common(10): print('  ',k,v,'/',tot[k])
rep=[k for k in sign if len(sig[k])>=3]
print('distinct signatures',len(sign),'in >=3 sessions',len(rep),'covering errors',sum(sign[k] for k in rep))
for k in sorted(rep,key=lambda k:-len(sig[k]))[:40]: print(len(sig[k]),sign[k],k[:190].replace('\n',' ⏎ '))
pre.sort(); q=lambda i,p: sorted(x[i] for x in pre)[int(len(pre)*p)]
print('pre-first-write sessions',len(pre),'calls p50/p90',q(0,.5),q(0,.9),'tool results',q(1,.5),q(1,.9),'tok',int(q(2,.5)),int(q(2,.9)),'min %.1f %.1f'%(q(3,.5)/60,q(3,.9)/60))
print('compactions',len(comp),C(c[0] for c in comp)); p=sorted(c[1] for c in comp if c[1]); po=sorted(c[2] for c in comp if c[2]); print('pre',p[len(p)//2],'post',po[len(po)//2])
