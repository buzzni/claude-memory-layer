import pickle,sys,collections,re,os,time,json
D=pickle.load(open(sys.argv[1],'rb'))
T0=time.mktime((2026,12,10,0,0,0,0,0,-1))
C=collections.Counter
# --- cache rewrite analysis
glob=set(); rew=C(); rewn=C(); inc=0; totcw=0
gapb=C()
for f,ev in D:
    sub='/subagents/' in f; prev=None; last_t=None; compacted=False; calls={}
    order=[]
    for e in ev:
        if e['k']=='c': order.append(('c',e))
        elif e['k']=='a' and e['id']:
            if e['id'] in calls:
                calls[e['id']]['last']=e['t'] or calls[e['id']]['last']; continue
            r=dict(e); r['last']=e['t']; calls[e['id']]=r; order.append(('a',r))
    for k,r in order:
        if k=='c': compacted=True; continue
        if r['id'] in glob or (r['t'] or 0)<T0:
            prev=r; compacted=False; continue
        glob.add(r['id'])
        ctx=r['inp']+r['cw']+r['cr']; totcw+=r['cw']
        w=(r['cw1h']*2+(r['cw']-r['cw1h'])*1.25)
        if prev is None: why='first call'
        else:
            pctx=prev['inp']+prev['cw']+prev['cr']
            if r['cr']<0.6*pctx and r['cw']>20000:
                gap=(r['t'] or 0)-(prev['last'] or 0)
                if compacted: why='after compaction'
                elif prev['model']!=r['model']: why='model switch'
                elif gap>3600: why='idle >1h'
                elif gap>300: why='idle 5m-1h'
                else: why='miss <5m'
            else: why='incremental'
        rew[(sub,why)]+=w; rewn[(sub,why)]+=1
        prev=r; compacted=False
tw=sum(rew.values())
for k,v in rew.most_common(): print('%-30s n=%6d  weightedM=%6.1f  %4.1f%% of cache-write cost'%(k,rewn[k],v/1e6,100*v/tw))
