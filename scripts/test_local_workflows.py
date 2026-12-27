"""Check the two hosted runner plans without secrets, a network, or a YAML dependency."""

import json
from pathlib import Path
import re
import unittest


WORKFLOWS = Path(__file__).resolve().parents[1] / ".github" / "workflows"


def matrix_expression(workflow, key):
    # Fold the literal runner choices as YAML does. Never evaluate workflow expressions.
    block = workflow.split(f"        {key}: >-\n", 1)[1].split("\n\n", 1)[0]
    return " ".join(line.strip() for line in block.splitlines())


class LocalWorkflowTests(unittest.TestCase):
    def test_only_marked_main_push_selects_windows_ci(self):
        ci = (WORKFLOWS / "ci.yml").read_text(encoding="utf-8")
        self.assertIn("name: Verify (${{ matrix.os }})", ci)
        guard, choices = matrix_expression(ci, "os").rsplit(" && ", 1)
        self.assertEqual(guard, "${{ fromJSON(github.repository == 'cyhmforever-star/nai-local-studio' && "
                         "github.event_name == 'push' && github.ref == 'refs/heads/main' && "
                         "startsWith(github.event.head_commit.message, 'release(local-macos): ')")
        match = re.fullmatch(r"'([^']+)' \|\| '([^']+)'\) }}", choices)
        self.assertIsNotNone(match)
        self.assertEqual(json.loads(match[1]), ["windows-2025"])
        self.assertEqual(json.loads(match[2]), ["macos-15", "windows-2025"])

    def test_bundle_matrix_requires_verified_local_mode_and_defaults_to_both(self):
        workflow = (WORKFLOWS / "release.yml").read_text(encoding="utf-8")
        self.assertIn("if: github.event_name == 'workflow_dispatch' || needs.authorize.outputs.verified == 'true'",
                      workflow)
        guard, choices = matrix_expression(workflow, "include").rsplit(" && ", 1)
        self.assertEqual(guard, "${{ fromJSON(format( github.event_name == 'push' && "
                         "needs.authorize.outputs.verified == 'true' && needs.authorize.outputs.local_macos == 'true'")
        match = re.fullmatch(r"'([^']+)' \|\| '([^']+)', '([^']+)', '([^']+)' \)\) }}", choices)
        self.assertIsNotNone(match)
        local, hosted, *rows = match.groups()
        windows = dict(label="windows-x64", os="windows-2025", target="x86_64-pc-windows-msvc",
                       bundles="nsis,msi", artifact_name="nai-local-studio-windows-x64-installers")
        macos = dict(label="macos-arm64", os="macos-15", target="aarch64-apple-darwin",
                     bundles="app,dmg", artifact_name="nai-local-studio-macos-arm64-bundle")
        self.assertEqual(json.loads(local.format(*rows)), [windows])
        self.assertEqual(json.loads(hosted.format(*rows)), [windows, macos])

    def test_hosted_publication_requires_explicit_cloud_verification(self):
        workflow = (WORKFLOWS / "release.yml").read_text(encoding="utf-8")
        gate, rest = workflow.split("\n  bundle:\n")
        bundle, publish = rest.split("\n  publish:\n")
        self.assertIn("local_macos: ${{ steps.gate.outputs.local_macos }}", gate)
        for job in (gate, publish):
            self.assertIn("      statuses: read", job)
        self.assertNotIn("statuses:", bundle)
        self.assertNotIn("contents: write", gate + bundle)
        condition = publish.split("    if: >-\n")[1].split("    runs-on:")[0]
        self.assertEqual(" ".join(condition.split()),
                         "github.repository == 'cyhmforever-star/nai-local-studio' && github.event_name == 'push' && "
                         "github.ref_type == 'tag' && needs.authorize.outputs.verified == 'true' && "
                         "needs.authorize.outputs.local_macos == 'false'")


if __name__ == "__main__":
    unittest.main()
