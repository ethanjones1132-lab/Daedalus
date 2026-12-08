class Queue {
  private int size() { return 0; }
  void reset() {}
}

interface Resettable {
  void reset();
}

enum State { READY, DONE }
