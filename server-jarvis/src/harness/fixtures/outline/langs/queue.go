package queue

type Queue struct {
	size int
}

func (q *Queue) Push(value string) error {
	return nil
}

type Resettable interface {
	Reset()
}

func NewQueue() *Queue { return &Queue{} }
