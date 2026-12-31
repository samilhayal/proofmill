# Finished work is also on GitHub

**Why it came up.** Unless the owner had chosen a push at the start, a whole night of work lay on one disk.

**Decision.** Every part that has joined and passed is sent to GitHub on the work's own branch, when the project's work goes there. For a new app the suggested choice also joins the main branch and pushes it at the end. For an app that exists the suggested choice is the branch alone, because a push to a main branch often updates a live site. A branch of unfinished work goes only to a repository that GitHub confirms is private; for any other place the owner has to say yes to that work. A repository is opened after the owner's yes, and always private. Joining high-risk work to the main branch on GitHub still needs a yes; its copy on a branch does not.

**What it costs.** Branches stay on GitHub until somebody deletes them. Projects on other hosts get no copies on the way, only the final push. A branch is held back when it seems to hold a secret, when commits of the owner would go out with it, or when a workflow deploys any branch. Hosting services that build a preview of every branch are not detected. Going live and stepping back to an older version are left out on purpose: phone stores have no way back, and an older version does not bring back changed data.
