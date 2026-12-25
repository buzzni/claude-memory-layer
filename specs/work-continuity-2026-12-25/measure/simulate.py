# compaction cap sim with re-exploration penalty; plus output cap and startup overhead effects
import sys,pickle,time,collections
D=pickle.load(open(sys.argv[1],'rb')); T0=time.mktime((2026,12,10,0,0,0,0,0,-1))
S=[];seen=set()
for f,ev in D:
    if '/subagents/' in f: continue
    best={};seq=[]
    for e in ev:
        if e['k']=='a' and e['id'] and (e['t'] or 0)>=T0 and e['id'] not in seen:
            if e['id'] not in best: seq.append(e['id']); best[e['id']]=e
            elif e['out']>best[e['id']]['out']: best[e['id']]=e
    seen|=set(best)
    if seq: S.append([(best[i]['inp']+best[i]['cw']+best[i]['cr'],best[i]) for i in seq])
def real(e): return e['cr']*.1+e['cw1h']*2+(e['cw']-e['cw1h'])*1.25+e['inp']
R=sum(real(e) for s in S for _,e in s); O=sum(e['out']*5 for s in S for _,e in s); print('real M',R/1e6,'out M',O/1e6)
def sim(cap,post,pen,growth=1.0,start_cut=0):
    tot=0;n=0
    for s in S:
        c=None;prev=None;floor=0
        for ctx,e in s:
            rw=prev and e['cr']<0.6*prev and e['cw']>20000
            if c is None: c=max(20000,ctx-start_cut); tot+=c*2
            else:
                g=0 if ctx<prev*0.6 else min(max(0,ctx-prev),60e3)*growth
                if c+g>cap: n+=1; tot+=cap*.1+4000*5; c=post-start_cut+pen; tot+=c*2+pen*0.1*3
                elif rw: c+=g; tot+=c*2
                else: tot+=c*.1+g*2; c+=g
            prev=ctx
    return tot,n
POST=136e3
b,nb=sim(367e3,POST,0); print('today model: input %.0fM resets %d (real %.0fM, 170~256)'%(b/1e6,nb,R/1e6))
base=b+O
for lab,a in (('cap 300k',(300e3,POST,0)),('cap 250k',(250e3,POST,0)),('cap 200k',(200e3,POST,0)),
 ('floor -30k only',(367e3,POST,0,1,30e3)),('floor -50k only',(367e3,POST,0,1,50e3)),
 ('floor -30k, cap 250k',(250e3,POST,0,1,30e3)),('floor -50k, cap 250k',(250e3,POST,0,1,50e3)),
 ('tool output growth -10%',(367e3,POST,0,.90)),('tool output growth -20%',(367e3,POST,0,.80)),
 ('exploration after compaction -15k',(367e3,POST-15e3,0)),
 ('combo: floor -30k, growth -10%, reexpl -15k',(367e3,POST-15e3,0,.9,30e3)),
 ('combo + cap 250k',(250e3,POST-15e3,0,.9,30e3))):
    t,n=sim(*a); print('%-48s input %.0fM  main-session total %+.0f%%  resets %d'%(lab,t/1e6,100*((t+O)/base-1),n))
