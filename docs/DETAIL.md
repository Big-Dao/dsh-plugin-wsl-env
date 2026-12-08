---
description: "The LLM's shell prior is POSIX; on Windows alone it lands in PowerShell/cmd. This plugin moves commands, files and the sandbox into a WSL distro so the model works in the shell its training assumed."
---

![Without the plugin the model writes bash syntax into PowerShell and fails; with it, commands, files and the sandbox run in a WSL distro's login bash over one stdio pipe](preview.svg)
