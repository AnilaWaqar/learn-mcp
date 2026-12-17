# Step 00 notes: readiness check

Started on 2026-12-17, after building steps 1 to 21.

The readiness check was added to the bootcamp after I had already started the steps, so I took it at the end. Before I read it, Claude made and pushed some of my commits. After reading it, I review, commit, tag and push in GitHub Desktop myself.

## Tool versions

| Tool | Version | Needed |
| --- | --- | --- |
| Node.js | 24.24.0 | 24.22.1 or later |
| npm | 11.21.3 | any |
| Git | 2.53.0.windows.1 | any |
| Cloudflare CLI (`npx cf@latest`) | 1.1.0 | any |
| Wrangler (`npx wrangler`, in step 21) | 4.172.1 | any |

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes (2026-12-17) | Nothing needed. In GitHub Desktop I read the diff of `NOTES.md`, committed it to `main` as `step-00: readiness check`, tagged it `step-00-done` and pushed both to my fork. |
| 2. The terminal | Yes (2026-12-17) | Nothing needed |
| 3. Reading TypeScript | Yes (2026-12-17) | Nothing needed |
| 4. HTTP, JSON and APIs | Yes (2026-12-17) | Nothing needed |
| 5. SQL basics | Yes (2026-12-17) | Nothing needed |
| 6. Keeping secrets safe | Yes (2026-12-17) | Nothing needed |
| 7. Working with Claude in a Claude project | Yes (2026-12-17) | Nothing needed. Folder `E:\Project\learn-mcp` open, origin is my fork `AnilaWaqar/learn-mcp`, and my own instruction says never commit or push. The `build-mcp-server` skill answered "remote server over HTTP" without editing files. Claude listed what it can reach, which matched `.claude/settings.local.json`; I then denied `git push` there and removed the blanket `wrangler` allow. Claude planned the version checks and waited for my approval, and I denied a file it wanted to create, which it then didn't make. |

## Reflection

- **What I learned:** Claude project threads do not automatically load skills from the repository. Skills need to be added to the account separately.
- **What was hard, and how I got past it:** I discovered that git push permission was enabled in Settings without my knowledge. I asked Claude about it and then denied that permission.
- **What I will learn next on my own:** I will learn the differences between the permission modes (Ask, Accept Edits, Auto, and Plan) and understand when to use each one.
