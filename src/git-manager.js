/**
 * Git Manager for NarratorIDE
 * Provides git status and diff information for narration
 */

const { execFile } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);
const path = require('path');

class GitManager {
  constructor(workspaceRoot) {
    this.workspaceRoot = workspaceRoot || process.cwd();
  }

  /**
   * Check if the workspace is a git repository
   */
  async isRepo() {
    try {
      await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: this.workspaceRoot });
      return true;
    } catch {
      return false;
    }
  }

  async getBranch() {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: this.workspaceRoot });
      return stdout.trim();
    } catch {
      return null;
    }
  }

  async getStatus() {
    try {
      const { stdout } = await execFileAsync('git', ['status', '--short'], { cwd: this.workspaceRoot });
      return stdout.trim().split('\n').filter(line => line.length > 0);
    } catch {
      return [];
    }
  }

  async getDiff(relativePath) {
    try {
      const { stdout } = await execFileAsync('git', ['diff', '--unified=0', '--', relativePath], { cwd: this.workspaceRoot });
      return stdout.trim();
    } catch {
      return null;
    }
  }

  async getStagedDiff(relativePath) {
    try {
      const { stdout } = await execFileAsync('git', ['diff', '--cached', '--unified=0', '--', relativePath], { cwd: this.workspaceRoot });
      return stdout.trim();
    } catch {
      return null;
    }
  }

  /**
   * Get summary of all changes
   */
  async getSummary() {
    try {
      const branch = await this.getBranch();
      const status = await this.getStatus();
      return {
        branch,
        modifiedCount: status.length,
        status: status.slice(0, 10), // Limit to top 10 files
      };
    } catch {
      return null;
    }
  }
}

module.exports = GitManager;
