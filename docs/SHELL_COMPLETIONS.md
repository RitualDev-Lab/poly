# Shell Completions

`poly` ships built-in shell auto-completion via `poly completion <shell>` for **Bash**, **Zsh**, **Fish**, and **PowerShell**, including dynamic workspace completions (`poly __complete run`, `poly __complete filter`, and all 60 ecosystems for `poly which`).

## Install

### Bash (`~/.bashrc`)

```bash
echo 'eval "$(poly completion bash)"' >> ~/.bashrc
source ~/.bashrc
```

### Zsh (`~/.zshrc`)

```zsh
echo 'eval "$(poly completion zsh)"' >> ~/.zshrc
source ~/.zshrc
```

### Fish (`~/.config/fish/completions/poly.fish`)

```fish
mkdir -p ~/.config/fish/completions
poly completion fish > ~/.config/fish/completions/poly.fish
```

### PowerShell (`$PROFILE`)

```powershell
Add-Content $PROFILE "`npoly completion powershell | Out-String | Invoke-Expression"
. $PROFILE
```

## Verify Completion Output

```bash
poly completion bash | head -n 5
# #!/usr/bin/env bash
# ⚡ Poly Bash Tab Completion
```
