import sys,pickle,time,collections
D=pickle.load(open(sys.argv[1],'rb')); T0=time.mktime((2026,12,10,0,0,0,0,0,-1))
tot=collections.defaultdict(list)
for f,ev in D:
    if '/subagents/' in f: continue
    cur=collections.Counter(); ctx=None
    for e in ev:
        if e['k'] in('at','hc') and (e['t'] or 0)>=T0: cur[e.get('s') or 'hook '+str(e.get('e'))]+=e['n']/3.2
        if e['k']=='u': cur['user']+=e['n']/3.2
        if e['k']=='a' and e['id']: ctx=e['inp']+e['cw']+e['cr']; break
    if ctx and ctx>30000:
        for k,v in cur.items(): tot[k].append(v)
        tot['TOTAL'].append(ctx); tot['invisible(system+tools)'].append(ctx-sum(cur.values()))
for k,v in sorted(tot.items(),key=lambda kv:-sum(kv[1])): v.sort(); print('%-28s n=%3d p50=%6d mean=%6d'%(k,len(v),v[len(v)//2],sum(v)/len(v)))
