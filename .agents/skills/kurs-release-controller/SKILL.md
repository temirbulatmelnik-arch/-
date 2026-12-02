---
name: kurs-release-controller
description: "Use before declaring a Kurs change complete or release-ready; enforce evidence, independent review, test/build status and data safety."
---
# kurs-release-controller

1. Прочитай QUALITY_GATES.md; проверь git diff, commit, version, результаты остальных применимых навыков и открытые findings.
2. Запусти quality-gate.mjs. Не считать unit/build заменой независимому финансовому эталону или интеграционному тесту. Проверь, что при баге есть red→green, не изменены тесты ради прохождения.
3. Проверь миграцию/rollback, отсутствие приватных данных, сохранение дизайна, реальное UI-поведение если доступно; зафиксируй не проверенное. При P0/P1 или неисполненном обязательном gate вердикт BLOCKED, не READY.
4. Проверь текущую CI-интеграцию и правила ветки; если отсутствуют — явно указать, не утверждать автоматическую блокировку. Не изменять release/deploy без разрешения.
5. Выход: READY / BLOCKED / LIMITED (не релиз), HEAD и diff, команды и exit codes, числа тестов, findings, ограничения, миграция, откат. Для финансового релиза отсутствие независимого ревью должно быть явно согласовано пользователем как исключение, а не замалчиваться.
