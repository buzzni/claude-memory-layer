import os,json,glob,time,re,pickle,datetime,hashlib,sys
root=os.path.expanduser('~/.claude/projects'); os.chdir(root)
T0=time.mktime((2026,12,10,0,0,0,0,0,-1))
files=[f for f in glob.glob('*/**/*.jsonl',recursive=True) if os.path.getmtime(f)>T0]
def ts(s):
    try: return datetime.datetime.fromisoformat(s.replace('Z','+00:00')).timestamp()
    except: return None
def clen(c):
    if c is None: return 0
    if isinstance(c,str): return len(c)
    if isinstance(c,list):
        n=0
        for b in c:
            if isinstance(b,dict):
                if b.get('type')=='text': n+=len(b.get('text') or '')
                elif b.get('type')=='image': n+=6000
                else: n+=len(json.dumps(b,ensure_ascii=False))
            else: n+=len(str(b))
        return n
    return len(json.dumps(c,ensure_ascii=False))
def ctext(c):
    if isinstance(c,str): return c
    if isinstance(c,list): return '\n'.join((b.get('text') or '') for b in c if isinstance(b,dict))
    return ''
out=[]
for f in files:
    ev=[]; seen={}
    for line in open(f,errors='ignore'):
        try:d=json.loads(line)
        except: continue
        t=d.get('type'); tt=ts(d.get('timestamp') or '')
        if t=='assistant':
            m=d.get('message',{}); mid=m.get('id'); u=m.get('usage') or {}
            cc=u.get('cache_creation') or {}
            rec=dict(k='a',t=tt,id=mid,model=m.get('model'),inp=u.get('input_tokens',0),cr=u.get('cache_read_input_tokens',0) or 0,cw=u.get('cache_creation_input_tokens',0) or 0,cw1h=cc.get('ephemeral_1h_input_tokens',0) or 0,out=u.get('output_tokens',0) or 0,tools=[],txt=0,cwd=d.get('cwd'),br=d.get('gitBranch'))
            for b in m.get('content') or []:
                if not isinstance(b,dict): continue
                if b.get('type')=='tool_use': rec['tools'].append((b.get('id'),b.get('name'),b.get('input') or {}))
                elif b.get('type')=='text': rec['txt']+=len(b.get('text') or '')
            ev.append(rec)
        elif t=='user':
            m=d.get('message',{}); c=m.get('content')
            if isinstance(c,list) and any(isinstance(b,dict) and b.get('type')=='tool_result' for b in c):
                for b in c:
                    if isinstance(b,dict) and b.get('type')=='tool_result':
                        x=ctext(b.get('content'))
                        ev.append(dict(k='r',t=tt,id=b.get('tool_use_id'),n=clen(b.get('content')),err=bool(b.get('is_error')),head=x[:400],tail=x[-300:] if len(x)>400 else '',h=hashlib.md5(x.encode('utf8','ignore')).hexdigest()))
            else:
                x=ctext(c); ev.append(dict(k='u',t=tt,n=clen(c),head=x[:300],meta=bool(d.get('isMeta')),compact=bool(d.get('isCompactSummary'))))
        elif t=='attachment':
            a=d.get('attachment',{}); k=a.get('type')
            if k in('hook_success','hook_cancelled','hook_non_blocking_error'):
                ev.append(dict(k='h',t=tt,e=a.get('hookEvent'),cmd=(a.get('command') or '')[:400],ms=a.get('durationMs'),n=len(a.get('stdout') or ''),st=k,id=a.get('toolUseID')))
            elif k=='hook_additional_context':
                ev.append(dict(k='hc',t=tt,e=a.get('hookEvent'),n=clen(a.get('content')) if isinstance(a.get('content'),str) else sum(len(str(x)) for x in a.get('content') or []),head=str(a.get('content'))[:200]))
            else:
                n=0
                if k in('file','edited_text_file','skill_listing','instructions','mcp_instructions_delta','deferred_tools_delta','agent_listing_delta','queued_command','invoked_skills','task_status'): n=len(json.dumps(a,ensure_ascii=False))
                ev.append(dict(k='at',t=tt,s=k,n=n,fn=a.get('filename')))
        elif t=='system':
            st=d.get('subtype')
            if st=='compact_boundary': ev.append(dict(k='c',t=tt,meta={k:v for k,v in (d.get('compactMetadata') or {}).items() if isinstance(v,(int,str))}))
            elif st=='turn_duration': ev.append(dict(k='td',t=tt,ms=d.get('durationMs')))
        elif t=='cost-state': ev.append(dict(k='cost',d={k:v for k,v in d.items() if not isinstance(v,(list,))}))
    out.append((f,ev))
pickle.dump(out,open(sys.argv[1],'wb'))
print(len(out),sum(len(e) for _,e in out))
