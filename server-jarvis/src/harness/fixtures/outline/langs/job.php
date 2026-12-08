<?php
function normalize($value) {
  return trim($value);
}

class WorkItem {
  public function save() {}
  private function reset() {}
}

interface Resettable {
  public function reset();
}

trait Timestamped {
  public function stamp() {}
}
