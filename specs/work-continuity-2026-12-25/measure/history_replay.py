import sys,pickle,time,collections,re,os
D=pickle.load(open(sys.argv[1],'rb')); T0=time.mktime((2026,12,10,0,0,0,0,0,-1)); C=collections.Counter
EXT=r'(?:tsx?|jsx?|mjs|cjs|mts|py|swift|kt|java|go|rs|css|prisma|sql|ya?ml|json|md)'
PR=re.compile(r'(?<![\w=])((?:/|\./)?(?:[\w@.\-\[\]()]+/)*[\w@.\-\[\]()]+\.'+EXT+r')\b')
W=re.compile(r"(apply_patch|sed -i|(?<![<&2\d])>{1,2}\s*[\w./\-]+\."+EXT+r"\b|write_text\(|writeFileSync|open\([^)]*['\"]w['\"])")
TC=re.compile(r'\b(vitest|jest|pytest|npm (run )?test|pnpm [^|;]*test|playwright|node --test|tsx --test)\b')
def proj(c): return (c or '').split('/.aplus/worktrees/')[0]
def norm(p,cwd):
    p=re.sub(r'.*/\.aplus/worktrees/[^/]+/[^/]+/','',p); pr=proj(cwd)
    if p.startswith(pr+'/'): p=p[len(pr)+1:]
    return re.sub(r'^\./','',p)
def istest(p): return bool(re.search(r'(\.test\.|\.spec\.|test_\w+\.py|_test\.|/tests?/|^tests?/)',p))
sess=[]
for f,ev in D:
    main='/subagents/' not in f
    a=[e for e in ev if e['k']=='a' and e.get('cwd')]
    if not a or not main: continue
    cwd=a[0]['cwd']; s=dict(f=f,cwd=cwd,p=proj(cwd),t0=a[0]['t'],t1=a[-1]['t'],br=a[-1]['br'],views=[],edits=[],tests=[],firstw=None,long=[]); tm={}
    last=None
    for e in ev:
        if e['k']=='a':
            for i,nm,inp in e['tools']:
                tm[i]=(nm,inp,e['t'])
                cmd=str(inp.get('command','')) if nm=='Bash' else ''
                scr='scratchpad' in cmd or '/tmp/' in cmd
                if nm in('Edit','Write') : 
                    p=norm(str(inp.get('file_path','')),cwd)
                    if not p.startswith('/'): s['edits'].append((e['t'],p)); s['firstw']=s['firstw'] or e['t']
                elif cmd and W.search(cmd) and not scr:
                    for p in {norm(x,cwd) for x in PR.findall(cmd)}:
                        if not p.startswith('/') and '/' in p: s['edits'].append((e['t'],p))
                    s['firstw']=s['firstw'] or e['t']
                elif nm=='Read': s['views'].append((e['t'],norm(str(inp.get('file_path','')),cwd)))
                elif cmd and re.search(r'\b(cat|sed -n|head|tail|rg|grep|git (show|diff))\b',cmd):
                    for p in {norm(x,cwd) for x in PR.findall(cmd)}:
                        if '/' in p and not p.startswith('/'): s['views'].append((e['t'],p))
                if cmd and TC.search(cmd):
                    ts={norm(x,cwd) for x in PR.findall(cmd)}; ts={x for x in ts if istest(x)}
                    s['tests'].append((e['t'],frozenset(ts),i))
        elif e['k']=='r' and e['id'] in tm:
            nm,inp,t1=tm[e['id']]
            if nm=='Bash' and TC.search(str(inp.get('command',''))):
                d=(e['t'] or 0)-max(t1 or 0,last or 0); cmd=str(inp['command']); tg=any(istest(x) for x in PR.findall(cmd)); s['long'].append((d,tg))
        if e.get('t'): last=e['t']
    if (s['t0'] or 0)>=T0: sess.append(s)
sess.sort(key=lambda s:s['t0'])
real=[s for s in sess if 'automation-worktrees' not in s['cwd'] and '/var/folders' not in s['cwd']]
print('main sessions',len(sess),'dev sessions',len(real))
# continuity: previous session in same cwd / same project
same=[];sp=[]
for i,s in enumerate(real):
    pc=[x for x in real[:i] if x['cwd']==s['cwd'] and x['t1']<s['t1']]; pp=[x for x in real[:i] if x['p']==s['p']]
    if pc: same.append((s,pc[-1]))
    if pp: sp.append((s,pp))
print('dev sessions starting in a cwd that already had a session',len(same),'| project had earlier session',len(sp))
def early(s): return {p for t,p in s['views'] if s['firstw'] is None or t<=s['firstw']}
def cov(pairs,k):
    h=n=0;L=[]
    for s,prev in pairs:
        E=early(s)
        if len(E)<3: continue
        P=set()
        for x in (prev if isinstance(prev,list) else [prev]): P|={p for _,p in x['edits']}|({p for _,p in x['views']} if k=='all' else set())
        L.append(len(E&P)/len(E))
    L.sort(); return len(L),round(sum(L)/max(1,len(L)),2),(round(L[len(L)//2],2) if L else None)
print('early-view files covered by: prev same-cwd session edits',cov(same,'e'),'edits+views',cov(same,'all'),'| any earlier project session edits',cov(sp,'e'),'edits+views',cov(sp,'all'))
# test runs targeted vs untargeted
L=[x for s in sess for x in s['long']]
for tg in(True,False):
    x=sorted(d for d,t in L if t==tg); print('targeted' if tg else 'broad','n',len(x),'h %.1f'%(sum(x)/3600),'p50 %.0f p90 %.0f'%(x[len(x)//2],x[int(.9*len(x))]))
# edit->test prediction from earlier sessions
M=collections.defaultdict(C); hit=n=cand=0; same_name=0
for s in sess:
    E={p for _,p in s['edits'] if not istest(p)}; T=set().union(*[t for _,t,_ in s['tests']]) if s['tests'] else set()
    T={os.path.basename(x) for x in T}
    if E and T:
        for p in E:
            stem=re.sub(r'\.\w+$','',os.path.basename(p)); 
            pr=M[(s['p'],p)]
            if pr:
                n+=1; top=[x for x,_ in pr.most_common(3)]; cand+=len(top); hit+=any(x in T for x in top)
        for p in E:
            for x in T: M[(s['p'],p)][x]+=1
print('edited source files with history n',n,'top-3 predicted test actually run later in that session',hit,'%.0f%%'%(100*hit/max(1,n)))
