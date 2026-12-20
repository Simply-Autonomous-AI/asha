# The `train` environment's blocks (docs/plans/archive/model-training-team.md, its build notes "The blocks"): one module a
# block, each with `run(job)` answering the block's own result fields, which job.py writes beside the common ones.


class Refused(Exception):
    """A job a block will not run, or cannot finish: its message is the job's failure, on stderr."""
