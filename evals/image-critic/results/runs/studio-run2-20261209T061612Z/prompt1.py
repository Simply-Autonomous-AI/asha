# Prompt try 1 for the 8B (image-generation R48 (l) (2)): critic.json's prompt edited, module.json's sha256 for it follows.
import hashlib, json, sys
crit='modules/image_generation/critic.json'; man='modules/image_generation/module.json'
before=open(crit,'rb').read()
d=json.loads(before)
p=d['prompt']
edits=[
 ("2. Reply with one line starting `SEEN: ` that says in one sentence what the picture you judge shows.\n",
  "2. Reply with one line starting `SEEN: ` that says in one short sentence, at most 30 words, what the picture you judge shows — the things in it and where they are — and never whether it meets the request, which the ITEM lines say.\n"),
 ("in 0 to 1000 of the picture's width and height from its top-left corner, drawn tight",
  "in 0 to 1000 of the picture's width and height from its top-left corner — x0 where the thing's leftmost part is, x1 its rightmost, y0 its top and y1 its bottom, each edge read from the thing itself and never from another thing beside it — drawn tight"),
]
for a,b in edits:
    if p.count(a)!=1: sys.exit(f'not found once: {a[:60]}')
    p=p.replace(a,b)
d['prompt']=p
after=(json.dumps(d,indent=2,ensure_ascii=False)+'\n').encode()
open(crit,'wb').write(after)
m=open(man).read()
o=hashlib.sha256(before).hexdigest(); n=hashlib.sha256(after).hexdigest()
line=f'"critic.json": "{o}"'
if line not in m: sys.exit('manifest line missing')
open(man,'w').write(m.replace(line,f'"critic.json": "{n}"'))
print(o,'->',n)
