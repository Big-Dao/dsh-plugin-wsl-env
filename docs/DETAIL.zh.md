---
description: "LLM 的 shell 先验是 POSIX；只靠 Windows 时命令落进 PowerShell/cmd。本插件把命令、文件与沙箱移入 WSL 发行版，让模型在它训练时假设的那个 shell 里工作。"
---

![无插件时模型拿 bash 语法写 PowerShell 屡屡失败；有插件后命令、文件与沙箱在 WSL 发行版的登录 bash 中运行，中间只有一条 stdio 管道](preview.zh.svg)
