# wall clock
import pickle,sys,collections,re,os,time,json

D=pickle.load(open(sys.argv[1],'rb'))
T0=time.mktime((2026,12,10,0,0,0,0,0,-1)); C=collections.Counter
def bcls(cmd):
    c=cmd.strip()
    c=re.sub(r'^(cd [^;&|\n]+(&&|;)\s*)+','',c); c=re.sub(r'^(export )?([A-Z_]+=\S+\s+)+','',c)
    if re.search(r'\b(vitest|jest|pytest|npm (run )?test|pnpm .*test|playwright|yarn .*test|node --test|go test|tsx --test)\b',cmd): return 'test'
    if re.search(r'\b(tsc|typecheck|eslint|lint|npm run build|pnpm .*build|vite build|esbuild|xcodebuild|gradlew)\b',cmd): return 'build/lint'
    if re.search(r'\b(gh|glab) ',cmd): return 'gh'
    if re.search(r'\bgit\b',cmd): 
        return 'git'
    if re.search(r'\b(rg|grep|find|fd|ls)\b',cmd): return 'search'
    if re.search(r'\b(cat|sed|head|tail|awk|nl)\b',cmd): return 'file view'
    if re.search(r'\b(python3?|node|sqlite3|psql|jq)\b',cmd): return 'script/db'
    if re.search(r'\b(ssh|kubectl|docker|curl)\b',cmd): return 'remote'
    if re.search(r'\bsleep\b',cmd): return 'sleep'
    return 'other'
tool=C(); tn=C(); model=0; idle=0; hook=C(); hookn=C(); hl=collections.defaultdict(list); seen=set(); cap=C(); turns=[]
seenh=set()
for f,ev in D:
    if '/subagents/' in f: continue
    tm={}; last=None; tstart=None; lastk=None; pend={}
    for e in ev:
        t=e.get('t')
        if e['k']=='h' and t and t>=T0 and 'claude-memory-layer' in e['cmd'] and isinstance(e['ms'],int):
            kk=(e['id'],e['e'],e['cmd'][-40:],e['ms'])
            if kk not in seenh: seenh.add(kk); hl[e['e']].append(e['ms'])
        if t is None or t<T0: 
            if e['k'] in('a','r','u'): last=t; lastk=e['k']
            if e['k']=='a':
                for i,nm,inp in e['tools']: tm[i]=(nm,inp,t)
            continue
        if e['k']=='a':
            key=(e['id'],t)
            if last and lastk in('r','u','a') and key not in seen:
                d=t-last
                if d<1800: model+=max(0,d)
            seen.add(key)
            for i,nm,inp in e['tools']: tm[i]=(nm,inp,t)
            last=t; lastk='a'
        elif e['k']=='r':
            if e['id'] in tm and ('r',e['id']) not in seen:
                seen.add(('r',e['id'])); nm,inp,t1=tm[e['id']]
                base=max(t1 or t,last or t) 
                d=max(0,t-base)
                lab='Bash:'+bcls(str(inp.get('command',''))) if nm=='Bash' else nm if not nm.startswith('mcp__') else 'mcp'
                if nm in('AskUserQuestion','ExitPlanMode'): idle+=d
                else: tool[lab]+=d; tn[lab]+=1
            last=t; lastk='r'
        elif e['k']=='u':
            if last and lastk=='a': idle+=min(t-last,1e9)
            last=t; lastk='u'
T=model+sum(tool.values())
print('active h %.1f model h %.1f (%.0f%%) tools h %.1f  user-idle h %.0f'%(T/3600,model/3600,100*model/T,sum(tool.values())/3600,idle/3600))
for k,v in tool.most_common(18): print('  %-22s n=%5d h=%6.1f  %4.1f%%  avg %5.1fs'%(k,tn[k],v/3600,100*v/T,v/tn[k]))
for k,v in hl.items():
    v.sort(); print('CML hook',k,'n',len(v),'p50',v[len(v)//2],'p90',v[int(len(v)*.9)],'p99',v[int(len(v)*.99)],'sum h %.2f'%(sum(v)/3.6e6))
